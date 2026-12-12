import fs from 'node:fs';
import path from 'node:path';
import {
  ensureProjectForFolder,
  getProjectDisplayName,
  isHiddenSidecarProject,
} from './antigravity-projects.mjs';
import {
  DEFAULT_CHANNEL_CONTEXT_PROMPT,
  DEFAULT_MODELS,
  DEFAULT_SESSION_FOLDER_PATH,
  PERMISSION_PRESETS,
  saveConfig,
} from './config.mjs';
import { splitMessageChunks } from './qq-api.mjs';

export const HELP_TEXT = [
  '可用指令：',
  '/new [标题]      新建对话，未填则根据聊天内容生成标题',
  '/list            列出 QQ 会话（本工作区）',
  '/list all        列出全部会话夹，回复编号或名字进入',
  '/switch <编号>   切换（引用列表消息再回编号，编号不会过期）',
  '/switch <id>     按列表行尾那个 6 位 id 切换，例如 /switch e716f0',
  '/model <名字>    查看或切换模型（名字、编号或 id）',
  '/model 等级 <等级>  切换当前模型的推理等级',
  '/current         显示当前对话',
  '/cancel          中断当前任务',
  '/help            显示本帮助',
].join('\n');

const REASONING_LEVEL_MAP = new Map([
  ['low', { id: 'low', label: '低 (low)' }],
  ['低', { id: 'low', label: '低 (low)' }],
  ['medium', { id: 'medium', label: '中 (medium)' }],
  ['中', { id: 'medium', label: '中 (medium)' }],
  ['默认', { id: 'medium', label: '中 (medium)' }],
  ['default', { id: 'medium', label: '中 (medium)' }],
  ['high', { id: 'high', label: '高 (high)' }],
  ['高', { id: 'high', label: '高 (high)' }],
]);

export function toShortId(conversationId) {
  return String(conversationId || '')
    .replace(/-/g, '')
    .slice(0, 6)
    .toLowerCase();
}

export function resolvePermissionPreset(presetId) {
  const id = String(presetId || 'turbo').trim();
  return (
    PERMISSION_PRESETS.find((p) => p.id === id) || {
      id,
      name: id,
      profile: id,
      description: '自定义权限预设',
    }
  );
}

export function inferQQFileType(filePathOrName = '') {
  const ext = path.extname(String(filePathOrName)).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext)) return 1; // image
  if (['.mp4', '.mov', '.webm', '.mkv'].includes(ext)) return 2; // video
  if (['.silk', '.amr', '.mp3', '.wav', '.ogg'].includes(ext)) return 3; // voice
  return 4; // generic file
}

function getConversationTitle(conv) {
  return (
    conv?.annotations?.title ||
    conv?.state?.summary ||
    `未命名对话 (${toShortId(conv?.id)})`
  );
}

function getConversationFolder(conv) {
  if (conv?.metadata?.projectId) {
    return getProjectDisplayName(conv.metadata.projectId);
  }
  return conv?.annotations?.conversationGroupId || '默认工作区';
}

function summarizeToolArgs(toolName, args = {}) {
  if (!args || typeof args !== 'object') return '';
  if (args.CommandLine) return `命令：${String(args.CommandLine).slice(0, 260)}`;
  if (args.Path) return `路径：${String(args.Path)}`;
  if (args.TargetFile) return `文件：${String(args.TargetFile)}`;
  try {
    const json = JSON.stringify(args);
    return json.length > 260 ? `${json.slice(0, 260)}…` : json;
  } catch {
    return '';
  }
}

function formatRunState(runState) {
  if (runState === 'RUN_STATE_RUNNING') return '运行中';
  if (runState === 'RUN_STATE_CANCELLING') return '正在中断';
  if (runState === 'RUN_STATE_IDLE') return '空闲';
  return runState || '未知';
}

function formatAttachmentsBlock(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return '';
  const lines = ['[用户附带的 QQ 附件]'];
  attachments.forEach((att, idx) => {
    const name = att.filename || `attachment_${idx + 1}`;
    const type = att.content_type || 'unknown';
    const url = att.url ? (att.url.startsWith('http') ? att.url : `https://${att.url}`) : '';
    lines.push(`${idx + 1}. ${name} (${type})${url ? ` — ${url}` : ''}`);
  });
  return lines.join('\n');
}

export class QQBridgeCore {
  /**
   * @param {{
   *   config: import('./config.mjs').DEFAULT_CONFIG,
   *   configPath?: string,
   *   dataDir?: string,
   *   qqApi: import('./qq-api.mjs').QQApiClient,
   *   antigravity: import('./antigravity-client.mjs').AntigravityClient,
   *   store: import('./state-store.mjs').StateStore,
   *   logger?: Console
   * }} deps
   */
  constructor({ config, configPath, dataDir, qqApi, antigravity, store, logger = console }) {
    this.config = config;
    this.configPath = configPath;
    this.dataDir = dataDir || null;
    this.qqApi = qqApi;
    this.antigravity = antigravity;
    this.store = store;
    this.logger = logger;
    this.startedAt = new Date().toISOString();

    this.recentLogs = [];
    this.stats = { received: 0, sent: 0, failed: 0 };
    this.transportStatus = {
      state: 'offline', // 'offline' | 'connecting' | 'online' | 'listening' | 'error'
      detail: '等待配置',
      botUsername: null,
      updatedAt: new Date().toISOString(),
    };

    this.activeControllers = new Map(); // openid -> AbortController
    this.pendingAttachments = new Map(); // openid -> { attachments: [], lastMsgId, timer }
    this.replyBuffers = new Map(); // openid -> { parts: [], msgId, timer, resolvers: [] }
    this.pendingApprovals = new Map(); // openid -> Array<{ seq, conversationId, toolName, resolve, timer }>
    this.sessionAllowedTools = new Map(); // conversationId -> Set<toolName>
    this.approvalSeq = 0;

    this._loadPersistedLogs();
    this._recordLog('info', 'sys', 'startup', null, `QQ Bridge 已启动 (mode=${config.qq.mode})`);
  }

  _diagnosticsPath() {
    if (!this.dataDir) return null;
    return path.join(this.dataDir, 'diagnostics.jsonl');
  }

  _loadPersistedLogs() {
    const logPath = this._diagnosticsPath();
    if (!logPath || !fs.existsSync(logPath)) return;
    try {
      const lines = fs
        .readFileSync(logPath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-200);
      for (const line of lines) {
        const entry = JSON.parse(line);
        this.recentLogs.push(entry);
      }
    } catch {
      // Ignore corrupt diagnostics log
    }
  }

  _recordLog(level, direction, event, openid, message) {
    const entry = {
      time: new Date().toISOString(),
      level,
      direction, // 'in' | 'out' | 'sys'
      event,
      openid: openid || null,
      message: String(message),
    };
    if (direction === 'in') this.stats.received += 1;
    if (direction === 'out' && level !== 'error') this.stats.sent += 1;
    if (level === 'error') this.stats.failed += 1;

    this.recentLogs.push(entry);
    if (this.recentLogs.length > 200) {
      this.recentLogs.shift();
    }

    const logPath = this._diagnosticsPath();
    if (logPath) {
      try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8');
      } catch {
        // Non-fatal
      }
    }
  }

  clearDiagnostics() {
    this.recentLogs = [];
    this.stats = { received: 0, sent: 0, failed: 0 };
    const logPath = this._diagnosticsPath();
    if (logPath && fs.existsSync(logPath)) {
      try {
        fs.writeFileSync(logPath, '', 'utf8');
      } catch {
        // ignore
      }
    }
  }

  setTransportStatus({ state, detail, botUsername }) {
    this.transportStatus = {
      state: state || this.transportStatus.state,
      detail: detail !== undefined ? detail : this.transportStatus.detail,
      botUsername:
        botUsername !== undefined ? botUsername : this.transportStatus.botUsername,
      updatedAt: new Date().toISOString(),
    };
  }

  /**
   * Hot-reload permissions, behavior, allowlist, and model settings immediately
   * without restarting the sidecar.
   */
  reloadConfig(nextConfig) {
    if (!nextConfig) return;
    this.config = nextConfig;
    this._recordLog(
      'info',
      'sys',
      'config_reloaded',
      null,
      `配置已热更新（权限预设=${this.getPermissionPreset().id}，跨会话推送=${this.getBehavior().allowOtherSessionsPush ? '开' : '关'}，附件合并=${this.getBehavior().attachmentMergeWindowMs}ms，字数上限=${this.getBehavior().maxReplyChars}）`
    );
  }

  getBehavior() {
    const b = this.config.behavior || {};
    return {
      allowOtherSessionsPush: b.allowOtherSessionsPush !== false,
      attachmentMergeWindowMs:
        typeof b.attachmentMergeWindowMs === 'number' ? Math.max(0, b.attachmentMergeWindowMs) : 10000,
      autoProcessAttachmentsOnTimeout: b.autoProcessAttachmentsOnTimeout !== false,
      maxReplyChars: typeof b.maxReplyChars === 'number' ? Math.max(0, b.maxReplyChars) : 1500,
      replyAggregateSilenceMs:
        typeof b.replyAggregateSilenceMs === 'number' ? Math.max(0, b.replyAggregateSilenceMs) : 1500,
      channelContextPrompt:
        typeof b.channelContextPrompt === 'string' && b.channelContextPrompt.trim().length > 0
          ? b.channelContextPrompt
          : DEFAULT_CHANNEL_CONTEXT_PROMPT,
      sessionFolderPath:
        String(b.sessionFolderPath || '').trim() || DEFAULT_SESSION_FOLDER_PATH,
    };
  }

  getPermissionPreset() {
    return resolvePermissionPreset(this.config.permissions?.preset || 'turbo');
  }

  /**
   * Resolve the real Antigravity left-sidebar project for new QQ conversations.
   * Never uses hidden sidecar-internal projects; automatically registers
   * `behavior.sessionFolderPath` as a visible Antigravity project if needed.
   */
  resolveTargetProject() {
    const configuredId = String(this.config.antigravity?.projectId || '').trim();
    if (configuredId && !isHiddenSidecarProject(configuredId)) {
      return {
        id: configuredId,
        name: getProjectDisplayName(configuredId),
      };
    }
    const folderPath = this.getBehavior().sessionFolderPath;
    if (folderPath) {
      try {
        const proj = ensureProjectForFolder(folderPath);
        if (proj?.id) {
          return { id: proj.id, name: proj.name || folderPath };
        }
      } catch (err) {
        this._recordLog(
          'warn',
          'sys',
          'project_register_warn',
          null,
          `自动注册左侧项目失败（${folderPath}）：${err.message}`
        );
      }
    }
    return { id: undefined, name: folderPath || '默认工作区' };
  }

  getDefaultProjectLabel() {
    const configuredId = String(this.config.antigravity?.projectId || '').trim();
    if (configuredId && !isHiddenSidecarProject(configuredId)) {
      return getProjectDisplayName(configuredId);
    }
    const behavior = this.getBehavior();
    if (behavior.sessionFolderPath) {
      return path.basename(behavior.sessionFolderPath) || behavior.sessionFolderPath;
    }
    return '默认工作区';
  }

  /**
   * Called by PreToolUse hook via /ipc/approval-request when a QQ session needs
   * interactive permission confirmation on the user's phone.
   */
  async requestToolApproval({ conversationId, toolCall, cwd = '', timeoutMs = 150_000 }) {
    const toolName = String(toolCall?.name || 'unknown_tool');
    const sessions = Object.entries(this.store.listSessions());
    const matched = sessions.find(([, s]) => s && s.conversationId === conversationId);
    if (!matched) {
      return { decision: 'ask', reason: '未匹配到对应的 QQ 会话' };
    }
    const [openid, session] = matched;

    const allowedSet = this.sessionAllowedTools.get(conversationId);
    if (allowedSet && allowedSet.has(toolName)) {
      this._recordLog('info', 'sys', 'approval_auto_session', openid, `本会话已记住放行 ${toolName}`);
      return { decision: 'allow', reason: `已在 QQ 手机端设置本会话总是允许 ${toolName}` };
    }

    this.approvalSeq += 1;
    const seq = this.approvalSeq;
    const summary = summarizeToolArgs(toolName, toolCall?.args);

    const promptLines = [
      `⚠️ 权限确认请求 (#${seq})`,
      `工具：${toolName}`,
      summary ? summary : null,
      cwd ? `目录：${cwd}` : null,
      '',
      '请在 2 分钟内回复：',
      'y 或 允许 — 仅本次放行',
      'a 或 总是允许 — 本会话放行此类工具',
      'n 或 拒绝 — 拒绝执行',
    ].filter((l) => l !== null);

    try {
      await this.sendReply({
        openid,
        msgId: session.lastMsgId,
        forceText: true,
        content: promptLines.join('\n'),
      });
      this._recordLog('info', 'out', 'approval_pushed', openid, `已推送权限确认 (#${seq})：${toolName}`);
    } catch (err) {
      this._recordLog('error', 'out', 'approval_push_failed', openid, `推送权限确认失败：${err.message}`);
      return { decision: 'ask', reason: `推送确认到 QQ 失败：${err.message}` };
    }

    return new Promise((resolve) => {
      const queue = this.pendingApprovals.get(openid) || [];
      const item = {
        seq,
        conversationId,
        toolName,
        resolve: null,
        timer: null,
      };

      const finish = (decisionObj) => {
        if (item.timer) clearTimeout(item.timer);
        const cur = this.pendingApprovals.get(openid) || [];
        const remaining = cur.filter((x) => x.seq !== seq);
        if (remaining.length > 0) this.pendingApprovals.set(openid, remaining);
        else this.pendingApprovals.delete(openid);
        resolve(decisionObj);
      };

      item.resolve = finish;
      item.timer = setTimeout(() => {
        this._recordLog('warn', 'sys', 'approval_timeout', openid, `权限确认 (#${seq}) 超时，回退至电脑端`);
        Promise.resolve(
          this.sendReply({
            openid,
            msgId: this.store.getSession(openid)?.lastMsgId,
            forceText: true,
            content: `⏱️ 权限确认 (#${seq}) 超时，已回退到电脑端确认。`,
          })
        ).catch(() => {});
        finish({ decision: 'ask', reason: 'QQ 手机端确认超时，回退到电脑端确认' });
      }, timeoutMs);

      queue.push(item);
      this.pendingApprovals.set(openid, queue);
    });
  }

  async _tryHandleApprovalReply({ openid, msgId, rawContent }) {
    const queue = this.pendingApprovals.get(openid);
    if (!queue || queue.length === 0) return null;

    const match = rawContent.match(
      /^(y|yes|允许|同意|通过|确认|放行|a|always|总是允许|本次会话允许|n|no|拒绝|不同意|取消)(?:\s+#?(\d+))?$/i
    );
    if (!match) return null;

    const word = match[1].toLowerCase();
    const explicitSeq = match[2] ? Number(match[2]) : null;
    const item = explicitSeq ? queue.find((x) => x.seq === explicitSeq) : queue[0];
    if (!item) return null;

    // Refresh lastMsgId so subsequent agent reply has a fresh passive reply token
    this.store.setSession(openid, { lastMsgId: msgId });

    if (['a', 'always', '总是允许', '本次会话允许'].includes(word)) {
      let set = this.sessionAllowedTools.get(item.conversationId);
      if (!set) {
        set = new Set();
        this.sessionAllowedTools.set(item.conversationId, set);
      }
      set.add(item.toolName);
      this._recordLog('info', 'in', 'approval_always', openid, `QQ 手机端总是允许 ${item.toolName} (#${item.seq})`);
      await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: `✅ 已允许并记住本会话放行 ${item.toolName} (#${item.seq})。`,
      });
      item.resolve({ decision: 'allow', reason: '已在 QQ 手机端选择本会话总是允许' });
      return { handled: true, command: 'approval_reply', decision: 'allow', always: true };
    }

    if (['y', 'yes', '允许', '同意', '通过', '确认', '放行'].includes(word)) {
      this._recordLog('info', 'in', 'approval_allow', openid, `QQ 手机端允许 ${item.toolName} (#${item.seq})`);
      await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: `✅ 已允许执行 ${item.toolName} (#${item.seq})。`,
      });
      item.resolve({ decision: 'allow', reason: '已在 QQ 手机端确认放行' });
      return { handled: true, command: 'approval_reply', decision: 'allow' };
    }

    this._recordLog('info', 'in', 'approval_deny', openid, `QQ 手机端拒绝 ${item.toolName} (#${item.seq})`);
    await this.sendReply({
      openid,
      msgId,
      forceText: true,
      content: `❌ 已拒绝执行 ${item.toolName} (#${item.seq})。`,
    });
    item.resolve({ decision: 'deny', reason: '用户在 QQ 手机端拒绝了该操作' });
    return { handled: true, command: 'approval_reply', decision: 'deny' };
  }

  getAvailableModels() {
    const configured = this.config.antigravity?.availableModels;
    if (Array.isArray(configured) && configured.length > 0) {
      return configured;
    }
    return DEFAULT_MODELS;
  }

  isAuthorized(openid) {
    const list = this.config.security?.allowedOpenIds || [];
    if (list.length === 0) {
      return Boolean(this.config.security?.allowAllWhenEmpty);
    }
    return list.includes(openid);
  }

  /**
   * Resolve target openid and check `behavior.allowOtherSessionsPush`.
   */
  resolveAndAuthorizePush({ openid, callerConversationId }) {
    const behavior = this.getBehavior();
    let targetOpenId = String(openid || '').trim();

    if (!targetOpenId) {
      // Allow PC sessions to push without specifying openid if a default owner exists
      const sessions = Object.entries(this.store.listSessions());
      if (sessions.length > 0) {
        sessions.sort((a, b) =>
          String(b[1].updatedAt || '').localeCompare(String(a[1].updatedAt || ''))
        );
        targetOpenId = sessions[0][0];
      } else if ((this.config.security?.allowedOpenIds || []).length > 0) {
        targetOpenId = this.config.security.allowedOpenIds[0];
      }
    }

    if (!targetOpenId) {
      const err = '无法确定目标 QQ user_openid（请传入 openid 或先配置白名单）。';
      this._recordLog('error', 'out', 'push_rejected', null, err);
      return { ok: false, error: err };
    }

    if (!behavior.allowOtherSessionsPush && callerConversationId) {
      const session = this.store.getSession(targetOpenId);
      if (!session?.conversationId || session.conversationId !== callerConversationId) {
        const err = `已关闭「允许其他会话推送到 QQ」，会话 ${toShortId(callerConversationId)} 无权向 ${targetOpenId} 推送。`;
        this._recordLog('error', 'out', 'push_rejected', targetOpenId, err);
        return { ok: false, error: err };
      }
    }

    return { ok: true, openid: targetOpenId };
  }

  /**
   * Send a reply immediately to a QQ C2C user.
   * Respects `behavior.maxReplyChars`: when exceeded (and not forceText),
   * sends the full reply as a `.md` file without truncation.
   */
  async sendReply({ openid, content, msgId, forceText = false }) {
    const text = String(content ?? '').trim();
    if (!text) return { sent: 0, sentMsgId: null, sentAsFile: false };

    const { maxReplyChars } = this.getBehavior();

    // Send as .md file when exceeding maxReplyChars (0 = unlimited)
    if (!forceText && maxReplyChars > 0 && text.length > maxReplyChars && typeof this.qqApi.sendC2CFile === 'function') {
      const fileName = `reply-${Date.now()}.md`;
      if (this.dataDir) {
        try {
          const outboxDir = path.join(this.dataDir, 'outbox');
          fs.mkdirSync(outboxDir, { recursive: true });
          fs.writeFileSync(path.join(outboxDir, fileName), text, 'utf8');
        } catch {
          // Non-fatal
        }
      }
      const msgSeq = msgId ? this.store.nextMsgSeq(msgId) : 1;
      try {
        const res = await this.qqApi.sendC2CFile({
          openid,
          fileType: 4,
          fileData: Buffer.from(text, 'utf8').toString('base64'),
          fileName,
          caption: `回复共 ${text.length} 字（超过上限 ${maxReplyChars} 字），已作为 ${fileName} 发送。`,
          msgId,
          msgSeq,
        });
        if (msgId) this.store.markMsgReplied(msgId);
        this._recordLog(
          'info',
          'out',
          'send_md_file',
          openid,
          `发送 .md 文件 ${fileName}（${text.length} 字 > 上限 ${maxReplyChars} 字）`
        );
        return { sent: 1, sentMsgId: res?.id || null, sentAsFile: true, fileName };
      } catch (err) {
        this._recordLog(
          'error',
          'out',
          'send_md_file_failed',
          openid,
          `发送 .md 文件失败，回退为文本分段发送：${err.message}`
        );
        // Fallback to chunked text below so user never loses output
      }
    }

    // If maxReplyChars === 0 (unlimited), send without artificial truncation
    const chunks =
      maxReplyChars === 0 ? [text] : splitMessageChunks(text, Math.max(200, maxReplyChars), 5);
    let sent = 0;
    let lastSentId = null;

    try {
      for (const chunk of chunks) {
        const msgSeq = msgId ? this.store.nextMsgSeq(msgId) : 1;
        const res = await this.qqApi.sendC2CMessage({
          openid,
          content: chunk,
          msgId,
          msgSeq,
        });
        if (res?.id) lastSentId = res.id;
        sent += 1;
      }
      if (msgId) this.store.markMsgReplied(msgId);
      this._recordLog(
        'info',
        'out',
        'send_text',
        openid,
        `发送文本回复（${text.length} 字，${sent} 条）`
      );
      return { sent, sentMsgId: lastSentId, sentAsFile: false };
    } catch (err) {
      this._recordLog('error', 'out', 'send_text_failed', openid, `发送文本失败：${err.message}`);
      throw err;
    }
  }

  /**
   * Enqueue a reply through the reply aggregation silence window
   * (`behavior.replyAggregateSilenceMs`). Used for agent/MCP replies.
   */
  async enqueueAggregatedReply({ openid, content, msgId, callerConversationId }) {
    const auth = this.resolveAndAuthorizePush({ openid, callerConversationId });
    if (!auth.ok) {
      throw new Error(auth.error);
    }
    const targetOpenId = auth.openid;
    const text = String(content ?? '').trim();
    if (!text) return { sent: 0, aggregated: false };

    const effectiveMsgId = msgId || this.store.getSession(targetOpenId)?.lastMsgId;
    if (effectiveMsgId) {
      // Mark immediately so auto-fallback won't race during aggregation window
      this.store.markMsgReplied(effectiveMsgId);
    }

    const { replyAggregateSilenceMs } = this.getBehavior();
    if (replyAggregateSilenceMs <= 0) {
      return this.sendReply({
        openid: targetOpenId,
        content: text,
        msgId: effectiveMsgId,
      });
    }

    return new Promise((resolve, reject) => {
      let buf = this.replyBuffers.get(targetOpenId);
      if (!buf) {
        buf = { parts: [], msgId: effectiveMsgId, timer: null, waiters: [] };
        this.replyBuffers.set(targetOpenId, buf);
      }
      buf.parts.push(text);
      if (effectiveMsgId) buf.msgId = effectiveMsgId;
      buf.waiters.push({ resolve, reject });

      if (buf.timer) clearTimeout(buf.timer);
      buf.timer = setTimeout(() => {
        this._flushReplyBuffer(targetOpenId);
      }, replyAggregateSilenceMs);
    });
  }

  async _flushReplyBuffer(openid) {
    const buf = this.replyBuffers.get(openid);
    if (!buf) return;
    if (buf.timer) clearTimeout(buf.timer);
    this.replyBuffers.delete(openid);

    const combined = buf.parts.join('\n\n');
    const mergedCount = buf.parts.length;
    if (mergedCount > 1) {
      this._recordLog(
        'info',
        'out',
        'reply_aggregated',
        openid,
        `静默窗口聚合了 ${mergedCount} 条回复为 1 条（共 ${combined.length} 字）`
      );
    }

    try {
      const res = await this.sendReply({
        openid,
        content: combined,
        msgId: buf.msgId,
      });
      for (const w of buf.waiters) w.resolve({ ...res, aggregatedCount: mergedCount });
    } catch (err) {
      for (const w of buf.waiters) w.reject(err);
    }
  }

  /**
   * Send a local file / image / video or remote URL to a QQ C2C user.
   */
  async sendFile({ openid, filePath, url, fileType, caption = '', msgId, callerConversationId }) {
    const auth = this.resolveAndAuthorizePush({ openid, callerConversationId });
    if (!auth.ok) {
      throw new Error(auth.error);
    }
    const targetOpenId = auth.openid;
    const effectiveMsgId = msgId || this.store.getSession(targetOpenId)?.lastMsgId;

    // Flush any pending aggregated text first to preserve ordering
    if (this.replyBuffers.has(targetOpenId)) {
      await this._flushReplyBuffer(targetOpenId);
    }

    let fileData;
    let fileName;
    let resolvedType = fileType;

    if (filePath) {
      const absPath = path.resolve(filePath);
      if (!fs.existsSync(absPath)) {
        const err = `文件不存在：${absPath}`;
        this._recordLog('error', 'out', 'send_file_failed', targetOpenId, err);
        throw new Error(err);
      }
      fileName = path.basename(absPath);
      fileData = fs.readFileSync(absPath).toString('base64');
      if (!resolvedType) resolvedType = inferQQFileType(fileName);
    } else if (url) {
      fileName = path.basename(url.split('?')[0]) || 'media';
      if (!resolvedType) resolvedType = inferQQFileType(fileName);
    } else {
      throw new Error('必须提供 filePath 或 url');
    }

    const msgSeq = effectiveMsgId ? this.store.nextMsgSeq(effectiveMsgId) : 1;
    try {
      const res = await this.qqApi.sendC2CFile({
        openid: targetOpenId,
        fileType: resolvedType,
        url,
        fileData,
        fileName,
        caption,
        msgId: effectiveMsgId,
        msgSeq,
      });
      if (effectiveMsgId) this.store.markMsgReplied(effectiveMsgId);
      this._recordLog(
        'info',
        'out',
        'send_file',
        targetOpenId,
        `发送附件 ${fileName} (type=${resolvedType})`
      );
      return { ok: true, sentMsgId: res?.id || null, fileName, fileType: resolvedType };
    } catch (err) {
      this._recordLog(
        'error',
        'out',
        'send_file_failed',
        targetOpenId,
        `发送附件 ${fileName} 失败：${err.message}`
      );
      throw err;
    }
  }

  /**
   * Handle a QQ Bot Dispatch event (op: 0).
   * Only processes C2C_MESSAGE_CREATE (private chat).
   */
  async handleDispatchEvent(payload) {
    const eventType = payload?.t;
    const eventId = payload?.id || payload?.d?.id;
    const data = payload?.d || {};

    if (eventType !== 'C2C_MESSAGE_CREATE') {
      return { ignored: true, reason: `unsupported_event:${eventType || 'unknown'}` };
    }

    if (eventId && this.store.hasSeenEvent(eventId)) {
      return { ignored: true, reason: 'duplicate_event' };
    }
    if (eventId) {
      this.store.markEventSeen(eventId);
    }

    const openid = data?.author?.user_openid || data?.author?.id || '';
    const msgId = data?.id || '';
    const refMsgId =
      data?.message_reference?.message_id || data?.msg_reference?.message_id || null;
    const rawContent = String(data?.content ?? '').trim();
    const attachments = Array.isArray(data?.attachments) ? data.attachments : [];

    if (!openid || (!rawContent && attachments.length === 0)) {
      return { ignored: true, reason: 'empty_openid_or_content' };
    }

    this._recordLog(
      'info',
      'in',
      'c2c_receive',
      openid,
      `收到私聊：${rawContent ? rawContent.slice(0, 60) : '[纯附件]'}${attachments.length > 0 ? `（含 ${attachments.length} 个附件）` : ''}`
    );

    // Pairing command: /pair <CODE> (allowed even before user is in allowlist)
    if (rawContent && /^\/pair\s+\S+/i.test(rawContent)) {
      const code = rawContent.replace(/^\/pair\s+/i, '').trim();
      const res = this.store.completePairing(code, openid);
      if (res.ok) {
        const list = this.config.security.allowedOpenIds || [];
        if (!list.includes(openid)) {
          this.config.security.allowedOpenIds = [...list, openid];
          if (this.configPath) {
            try {
              saveConfig(this.config, this.configPath);
            } catch {
              // ignore in unit tests
            }
          }
        }
        this._recordLog('info', 'sys', 'pairing_ok', openid, `扫码配对成功并加入白名单`);
        await this.sendReply({
          openid,
          msgId,
          forceText: true,
          content: `配对成功！已将你的 QQ 账号加入白名单，现在可以直接发消息使用本机 Antigravity。\n发送 /help 查看全部可用指令。`,
        });
        return { handled: true, command: '/pair', paired: true };
      }
      await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: `配对失败（${res.reason === 'expired' ? '配对码已过期' : '配对码无效'}），请在电脑 Antigravity 的 QQ Bridge 控制台重新生成二维码。`,
      });
      return { handled: true, command: '/pair', paired: false };
    }

    // One-tap 2-minute owner claim window: any single C2C message automatically
    // binds the sender as whitelisted owner and closes the claim window immediately.
    if (!this.isAuthorized(openid)) {
      const claimRes = this.store.tryClaimOwner(openid);
      if (claimRes.ok) {
        const list = this.config.security.allowedOpenIds || [];
        if (!list.includes(openid)) {
          this.config.security.allowedOpenIds = [...list, openid];
          if (this.configPath) {
            try {
              saveConfig(this.config, this.configPath);
            } catch {
              // ignore in unit tests
            }
          }
        }
        this._recordLog('info', 'sys', 'owner_claimed', openid, `一键认主绑定成功并自动关闭绑定窗口`);
        await this.sendReply({
          openid,
          msgId,
          forceText: true,
          content: `认主绑定成功！已将你的 QQ 账号加入白名单并自动关闭绑定窗口。\n现在可以直接发消息使用本机 Antigravity（发送 /help 查看全部指令）。`,
        });
        return { handled: true, command: 'owner_claim', paired: true };
      }
    }

    // Bootstrap /whoami when allowlist is empty
    const allowlistEmpty = (this.config.security?.allowedOpenIds || []).length === 0;
    if (rawContent === '/whoami' && (this.isAuthorized(openid) || allowlistEmpty)) {
      await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: `你的 QQ user_openid：\n${openid}\n\n请将其填入 config.json 的 security.allowedOpenIds 中（或使用控制台扫码配对）。`,
      });
      return { handled: true, command: '/whoami' };
    }

    if (!this.isAuthorized(openid)) {
      this._recordLog('warn', 'in', 'unauthorized', openid, `拦截未授权私聊`);
      this.logger.warn(
        `[qq-bridge] Rejected unauthorized C2C message from user_openid=${openid}`
      );
      if (allowlistEmpty) {
        await this.sendReply({
          openid,
          msgId,
          forceText: true,
          content: `当前尚未配置白名单（allowedOpenIds 为空）。\n你的 user_openid 为：${openid}\n请在电脑上将该 OpenID 加入白名单，或在控制台使用扫码配对。`,
        });
      }
      return { ignored: true, reason: 'unauthorized', openid };
    }

    // Handle pure-attachment messages through the attachment merge window
    if (!rawContent && attachments.length > 0) {
      return this._handleAttachmentOnlyMessage({ openid, msgId, attachments });
    }

    // Handle pending permission approval replies from mobile QQ (y/允许, a/总是允许, n/拒绝)
    const approvalHandled = await this._tryHandleApprovalReply({ openid, msgId, rawContent });
    if (approvalHandled) {
      return approvalHandled;
    }

    // Slash commands (execute immediately without consuming attachment buffer unless normal chat)
    if (rawContent === '/help') {
      await this.sendReply({ openid, msgId, forceText: true, content: HELP_TEXT });
      return { handled: true, command: '/help' };
    }
    if (rawContent === '/current' || rawContent === '/status') {
      return this._handleCurrent({ openid, msgId });
    }
    if (rawContent === '/cancel') {
      return this._handleCancel({ openid, msgId });
    }
    if (rawContent === '/list' || /^\/list\s+all$/i.test(rawContent)) {
      const showAll = /^\/list\s+all$/i.test(rawContent);
      return this._handleList({ openid, msgId, showAll });
    }
    if (rawContent === '/switch' || /^\/switch\s+/i.test(rawContent)) {
      const target = rawContent.replace(/^\/switch/i, '').trim();
      return this._handleSwitch({ openid, msgId, target, refMsgId });
    }
    if (rawContent === '/model' || /^\/model\s+/i.test(rawContent)) {
      const arg = rawContent.replace(/^\/model/i, '').trim();
      return this._handleModel({ openid, msgId, arg });
    }
    if (rawContent === '/new' || /^\/new\s+/i.test(rawContent)) {
      const title = rawContent.replace(/^\/new/i, '').trim();
      return this._handleNew({ openid, msgId, title });
    }

    // Implicit list / folder selection
    if (refMsgId) {
      const quotedSnap = this.store.getListSnapshotByMsgId(refMsgId);
      if (quotedSnap) {
        if (/^\d+$/.test(rawContent)) {
          return this._handleSwitch({ openid, msgId, target: rawContent, refMsgId });
        }
        if (quotedSnap.type === 'folders') {
          const matchedFolder = quotedSnap.items.find(
            (f) => f.name.toLowerCase() === rawContent.toLowerCase()
          );
          if (matchedFolder) {
            return this._openFolder({ openid, msgId, folder: matchedFolder });
          }
        }
      }
    } else {
      const lastList = this.store.getLastListForUser(openid);
      if (
        lastList &&
        lastList.type === 'folders' &&
        Date.now() - (lastList.createdAt || 0) < 10 * 60 * 1000
      ) {
        if (/^\d+$/.test(rawContent)) {
          const folder = lastList.items[Number(rawContent) - 1];
          if (folder) return this._openFolder({ openid, msgId, folder });
        } else {
          const folder = lastList.items.find(
            (f) => f.name.toLowerCase() === rawContent.toLowerCase()
          );
          if (folder) return this._openFolder({ openid, msgId, folder });
        }
      }
    }

    // Merge any buffered attachments waiting for this text message
    let mergedAttachments = [...attachments];
    const pending = this.pendingAttachments.get(openid);
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      mergedAttachments = [...pending.attachments, ...mergedAttachments];
      this.pendingAttachments.delete(openid);
      this._recordLog(
        'info',
        'in',
        'attachments_merged',
        openid,
        `已将 ${pending.attachments.length} 个暂存附件与文字合并为一次提交`
      );
    }

    return this._dispatchToAntigravity({
      openid,
      msgId,
      promptBody: rawContent,
      attachments: mergedAttachments,
    });
  }

  async _handleAttachmentOnlyMessage({ openid, msgId, attachments }) {
    const { attachmentMergeWindowMs, autoProcessAttachmentsOnTimeout } = this.getBehavior();

    let pending = this.pendingAttachments.get(openid);
    if (!pending) {
      pending = { attachments: [], lastMsgId: msgId, timer: null };
      this.pendingAttachments.set(openid, pending);
    }
    pending.attachments.push(...attachments);
    pending.lastMsgId = msgId;

    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }

    if (attachmentMergeWindowMs === 0) {
      if (autoProcessAttachmentsOnTimeout) {
        const allAtts = [...pending.attachments];
        this.pendingAttachments.delete(openid);
        return this._dispatchToAntigravity({
          openid,
          msgId,
          promptBody: '（用户发送了附件，未附带文字，请直接查看并处理）',
          attachments: allAtts,
        });
      }
      this._recordLog(
        'info',
        'in',
        'attachments_waiting_text',
        openid,
        `已暂存 ${pending.attachments.length} 个附件，等待用户发送文字后一起处理`
      );
      return { handled: true, bufferedAttachments: pending.attachments.length };
    }

    pending.timer = setTimeout(() => {
      const current = this.pendingAttachments.get(openid);
      if (!current) return;
      current.timer = null;
      if (!this.getBehavior().autoProcessAttachmentsOnTimeout) {
        this._recordLog(
          'info',
          'in',
          'attachments_waiting_text',
          openid,
          `合并窗口到期，按设置继续暂存 ${current.attachments.length} 个附件等待文字`
        );
        return;
      }
      const allAtts = [...current.attachments];
      const latestMsgId = current.lastMsgId;
      this.pendingAttachments.delete(openid);
      this._recordLog(
        'info',
        'in',
        'attachments_auto_dispatch',
        openid,
        `等待 ${attachmentMergeWindowMs}ms 未收到文字，自动处理 ${allAtts.length} 个附件`
      );
      Promise.resolve(
        this._dispatchToAntigravity({
          openid,
          msgId: latestMsgId,
          promptBody: '（用户发送了附件，未附带文字，请直接查看并处理）',
          attachments: allAtts,
        })
      ).catch((err) => {
        this.logger.error('[qq-bridge] Auto-process attachments failed:', err);
      });
    }, attachmentMergeWindowMs);

    return {
      handled: true,
      bufferedAttachments: pending.attachments.length,
      mergeWindowMs: attachmentMergeWindowMs,
    };
  }

  async _handleNew({ openid, msgId, title }) {
    const targetProject = this.resolveTargetProject();
    const defaultProjectId = targetProject.id || '';
    const projectLabel = targetProject.name;
    const session = this.store.getSession(openid);
    const model = session?.model || this.config.antigravity.defaultModel || 'flash';
    const reasoningLevel =
      session?.reasoningLevel || this.config.antigravity.defaultReasoningLevel || 'medium';
    const preset = this.getPermissionPreset();

    if (title) {
      if (this.antigravity.hasLocalServer) {
        try {
          const created = await this.antigravity.createConversation({
            prompt: '',
            model,
            title,
            projectId: defaultProjectId || undefined,
            profile: preset.profile,
            tags: ['qq-bridge', 'c2c'],
          });
          const convId = created.conversationId;
          this.store.setSession(openid, {
            conversationId: convId,
            title,
            projectId: projectLabel,
            model,
            reasoningLevel,
            lockedPermissionPreset: null, // locks when first turn starts
            pendingTitle: null,
          });
          this._recordLog(
            'info',
            'sys',
            'new_conversation',
            openid,
            `新建对话 "${title}" (${toShortId(convId)})，待用权限预设=${preset.id}`
          );
          await this.sendReply({
            openid,
            msgId,
            forceText: true,
            content: `已新建对话：${title}  ${toShortId(convId)}\n项目：${projectLabel}\n权限预设：${preset.name}\n直接发送消息即可开始对话。`,
          });
          return { handled: true, command: '/new', conversationId: convId };
        } catch {
          // Fall through to pendingTitle
        }
      }

      this.store.setSession(openid, {
        conversationId: null,
        title: null,
        projectId: projectLabel,
        lockedPermissionPreset: null,
        pendingTitle: title,
      });
      await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: `已准备好新建对话「${title}」（默认项目：${projectLabel}，权限预设：${preset.name}），下一条消息将自动创建。`,
      });
      return { handled: true, command: '/new' };
    }

    this.store.setSession(openid, {
      conversationId: null,
      title: null,
      projectId: projectLabel,
      lockedPermissionPreset: null,
      pendingTitle: null,
    });
    await this.sendReply({
      openid,
      msgId,
      forceText: true,
      content: `已重置当前对话。下一条消息将在默认项目（${projectLabel}）中新建对话（权限预设：${preset.name}），并根据你的聊天内容自动生成标题。`,
    });
    return { handled: true, command: '/new' };
  }

  async _handleCurrent({ openid, msgId }) {
    const session = this.store.getSession(openid);
    const model = session?.model || this.config.antigravity.defaultModel || 'flash';
    const reasoningLevel =
      session?.reasoningLevel || this.config.antigravity.defaultReasoningLevel || 'medium';
    const preset = resolvePermissionPreset(
      session?.lockedPermissionPreset || this.config.permissions?.preset || 'turbo'
    );
    const presetStatus = session?.lockedPermissionPreset ? `${preset.name}（已锁定）` : `${preset.name}（首回合锁定）`;
    const defaultProject = this.getDefaultProjectLabel();

    let runState = 'N/A';
    let title = session?.title || '（未建立）';
    let projectName = session?.projectId || defaultProject;

    if (session?.conversationId && this.antigravity.hasLocalServer) {
      try {
        const conv = await this.antigravity.getConversation(session.conversationId);
        runState = formatRunState(conv?.state?.runState);
        title = getConversationTitle(conv);
        projectName = getConversationFolder(conv);
      } catch {
        runState = '无法连接本地服务';
      }
    }

    const lines = [
      '当前对话信息：',
      `- 标题：${title}`,
      `- 会话 ID：${session?.conversationId ? `${toShortId(session.conversationId)} (${session.conversationId})` : '（尚未建立，发消息自动创建）'}`,
      `- 所属项目：${projectName}`,
      `- 权限预设：${presetStatus}`,
      `- 运行状态：${runState}`,
      `- 当前模型：${model}`,
      `- 推理等级：${reasoningLevel}`,
    ];
    await this.sendReply({ openid, msgId, forceText: true, content: lines.join('\n') });
    return { handled: true, command: '/current' };
  }

  async _handleCancel({ openid, msgId }) {
    const session = this.store.getSession(openid);
    const controller = this.activeControllers.get(openid);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(openid);
    }

    // Reject any pending mobile permission approvals immediately so hook unblocks
    const pendingList = this.pendingApprovals.get(openid);
    if (pendingList && pendingList.length > 0) {
      for (const item of [...pendingList]) {
        item.resolve({ decision: 'deny', reason: '用户执行了 /cancel 中断任务' });
      }
    }

    if (!session?.conversationId) {
      await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: '当前没有正在进行的对话任务。',
      });
      return { handled: true, command: '/cancel', cancelled: false };
    }

    const res = await this.antigravity.cancelConversation(session.conversationId);
    this._recordLog(
      'info',
      'sys',
      'cancel',
      openid,
      `中断任务 ${toShortId(session.conversationId)} (rpcOk=${res.ok})`
    );
    await this.sendReply({
      openid,
      msgId,
      forceText: true,
      content: res.ok
        ? `已中断当前对话任务（${toShortId(session.conversationId)}）。`
        : `已停止本机等待并向对话 ${toShortId(session.conversationId)} 发送中断请求。`,
    });
    return { handled: true, command: '/cancel', cancelled: true };
  }

  async _handleList({ openid, msgId, showAll }) {
    const targetProject = this.resolveTargetProject();
    const defaultProjectId = targetProject.id || '';
    const projectLabel = targetProject.name;
    const session = this.store.getSession(openid);
    const currentId = session?.conversationId || null;

    if (showAll) {
      const convs = await this.antigravity.listConversations({ pageSize: 100 });
      if (convs.length === 0) {
        await this.sendReply({
          openid,
          msgId,
          forceText: true,
          content: '暂未查询到任何 Antigravity 会话夹。',
        });
        return { handled: true, command: '/list all', count: 0 };
      }

      const folderMap = new Map();
      for (const conv of convs) {
        const folderName = getConversationFolder(conv);
        if (!folderMap.has(folderName)) {
          folderMap.set(folderName, {
            name: folderName,
            projectId: conv?.metadata?.projectId || '',
            conversations: [],
          });
        }
        folderMap.get(folderName).conversations.push({
          id: conv.id,
          shortId: toShortId(conv.id),
          title: getConversationTitle(conv),
          projectId: folderName,
        });
      }

      const folders = [...folderMap.values()];
      const lines = [`全部会话夹（共 ${folders.length} 个）：`];
      folders.forEach((f, idx) => {
        const isDefault =
          defaultProjectId && f.projectId === defaultProjectId ? ' [默认项目]' : '';
        lines.push(`${idx + 1}. ${f.name}${isDefault}（${f.conversations.length} 个对话）`);
      });
      lines.push('');
      lines.push('回复编号或名字进入会话夹（引用本消息回复编号不会过期）。');

      const { sentMsgId } = await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: lines.join('\n'),
      });
      this.store.saveListSnapshot({
        openid,
        type: 'folders',
        items: folders,
        sentMsgId,
      });
      return { handled: true, command: '/list all', count: folders.length };
    }

    const convs = await this.antigravity.listConversations({
      projectId: defaultProjectId || undefined,
      pageSize: 20,
    });
    if (convs.length === 0) {
      await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: `当前工作区（${projectLabel}）暂无会话。\n发送 /list all 查看全部会话夹，或直接发消息新建对话。`,
      });
      return { handled: true, command: '/list', count: 0 };
    }

    const items = convs.map((conv) => ({
      id: conv.id,
      shortId: toShortId(conv.id),
      title: getConversationTitle(conv),
      projectId: getConversationFolder(conv),
    }));

    const lines = [`本工作区会话（${projectLabel}）：`];
    items.forEach((item, idx) => {
      const mark = item.id === currentId ? '[当前] ' : '';
      lines.push(`${idx + 1}. ${mark}${item.title}  ${item.shortId}`);
    });
    lines.push('');
    lines.push('使用 /switch <编号> 或 /switch <6位id> 切换（引用本消息回复编号不会过期）。');

    const { sentMsgId } = await this.sendReply({
      openid,
      msgId,
      forceText: true,
      content: lines.join('\n'),
    });
    this.store.saveListSnapshot({
      openid,
      type: 'conversations',
      items,
      sentMsgId,
    });
    return { handled: true, command: '/list', count: items.length };
  }

  async _openFolder({ openid, msgId, folder }) {
    const currentId = this.store.getSession(openid)?.conversationId || null;
    const items = folder.conversations || [];
    if (items.length === 0) {
      await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: `会话夹「${folder.name}」中暂无对话。`,
      });
      return { handled: true, command: 'open_folder', count: 0 };
    }

    const lines = [`会话夹「${folder.name}」（共 ${items.length} 个对话）：`];
    items.forEach((item, idx) => {
      const mark = item.id === currentId ? '[当前] ' : '';
      lines.push(`${idx + 1}. ${mark}${item.title}  ${item.shortId}`);
    });
    lines.push('');
    lines.push('使用 /switch <编号> 或 /switch <6位id> 切换（引用本消息回复编号不会过期）。');

    const { sentMsgId } = await this.sendReply({
      openid,
      msgId,
      forceText: true,
      content: lines.join('\n'),
    });
    this.store.saveListSnapshot({
      openid,
      type: 'conversations',
      items,
      sentMsgId,
    });
    return { handled: true, command: 'open_folder', folder: folder.name, count: items.length };
  }

  async _handleSwitch({ openid, msgId, target, refMsgId }) {
    if (!target) {
      await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: '用法：/switch <编号> 或 /switch <6位id>（例如 /switch e716f0）',
      });
      return { handled: true, command: '/switch' };
    }

    const quotedSnap = refMsgId ? this.store.getListSnapshotByMsgId(refMsgId) : null;
    const activeSnap = quotedSnap || this.store.getLastListForUser(openid);

    if (/^\d+$/.test(target)) {
      const idx = Number(target);
      if (!activeSnap || !Array.isArray(activeSnap.items) || activeSnap.items.length === 0) {
        await this.sendReply({
          openid,
          msgId,
          forceText: true,
          content: '未找到对应的列表，请先发送 /list 或 /list all（或引用之前的列表消息再回复编号）。',
        });
        return { handled: true, command: '/switch', found: false };
      }

      const picked = activeSnap.items[idx - 1];
      if (!picked) {
        await this.sendReply({
          openid,
          msgId,
          forceText: true,
          content: `编号 ${idx} 超出范围（当前列表共 ${activeSnap.items.length} 项）。`,
        });
        return { handled: true, command: '/switch', found: false };
      }

      if (activeSnap.type === 'folders') {
        return this._openFolder({ openid, msgId, folder: picked });
      }

      this.store.setSession(openid, {
        conversationId: picked.id,
        title: picked.title,
        projectId: picked.projectId || '默认工作区',
        lockedPermissionPreset: null, // adopted session locks on its first QQ turn
        pendingTitle: null,
      });
      this._recordLog('info', 'sys', 'switch', openid, `切换会话 -> ${picked.shortId}`);
      await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: `已切换到对话：${picked.title}  ${picked.shortId}\n所属项目：${picked.projectId || '默认工作区'}`,
      });
      return { handled: true, command: '/switch', conversationId: picked.id };
    }

    const norm = target.replace(/-/g, '').toLowerCase();
    let matched = null;

    if (activeSnap?.type === 'conversations') {
      matched = activeSnap.items.find(
        (item) =>
          item.shortId === norm ||
          item.id.replace(/-/g, '').toLowerCase().startsWith(norm)
      );
    }

    if (!matched) {
      const allConvs = await this.antigravity.listConversations({ pageSize: 100 });
      const found = allConvs.find((c) => {
        const cleanId = String(c.id || '').replace(/-/g, '').toLowerCase();
        return toShortId(c.id) === norm || cleanId.startsWith(norm);
      });
      if (found) {
        matched = {
          id: found.id,
          shortId: toShortId(found.id),
          title: getConversationTitle(found),
          projectId: getConversationFolder(found),
        };
      }
    }

    if (!matched) {
      await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: `未找到 ID 为 "${target}" 的会话，请发送 /list 或 /list all 查看可用 6 位 ID。`,
      });
      return { handled: true, command: '/switch', found: false };
    }

    this.store.setSession(openid, {
      conversationId: matched.id,
      title: matched.title,
      projectId: matched.projectId || '默认工作区',
      lockedPermissionPreset: null,
      pendingTitle: null,
    });
    this._recordLog('info', 'sys', 'switch', openid, `切换会话 -> ${matched.shortId}`);
    await this.sendReply({
      openid,
      msgId,
      forceText: true,
      content: `已切换到对话：${matched.title}  ${matched.shortId}\n所属项目：${matched.projectId || '默认工作区'}`,
    });
    return { handled: true, command: '/switch', conversationId: matched.id };
  }

  async _handleModel({ openid, msgId, arg }) {
    const models = this.getAvailableModels();
    const session = this.store.getSession(openid);
    const currentModel = session?.model || this.config.antigravity.defaultModel || 'flash';
    const currentLevel =
      session?.reasoningLevel || this.config.antigravity.defaultReasoningLevel || 'medium';

    if (!arg) {
      const lines = [
        `当前模型：${currentModel}`,
        `当前推理等级：${currentLevel}`,
        '',
        '可选模型：',
      ];
      models.forEach((m, idx) => {
        const mark = m.id === currentModel ? ' [当前]' : '';
        lines.push(`${idx + 1}. ${m.name} (${m.id})${mark}`);
      });
      lines.push('');
      lines.push('切换模型：/model <编号|名字|id>');
      lines.push('切换推理等级：/model 等级 <低|中|高|low|medium|high>');
      await this.sendReply({ openid, msgId, forceText: true, content: lines.join('\n') });
      return { handled: true, command: '/model' };
    }

    const levelMatch = arg.match(/^(?:等级|level)\s+(.+)$/i);
    if (levelMatch) {
      const rawLevel = levelMatch[1].trim().toLowerCase();
      const mapped = REASONING_LEVEL_MAP.get(rawLevel);
      if (!mapped) {
        await this.sendReply({
          openid,
          msgId,
          forceText: true,
          content: `不支持的推理等级「${levelMatch[1].trim()}」。可选：低(low)、中(medium)、高(high)。`,
        });
        return { handled: true, command: '/model 等级', ok: false };
      }
      this.store.setSession(openid, { reasoningLevel: mapped.id });
      await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: `已将当前模型（${currentModel}）的推理等级切换为：${mapped.label}`,
      });
      return { handled: true, command: '/model 等级', reasoningLevel: mapped.id };
    }

    let targetModelId = arg;
    let displayLabel = arg;
    if (/^\d+$/.test(arg)) {
      const picked = models[Number(arg) - 1];
      if (!picked) {
        await this.sendReply({
          openid,
          msgId,
          forceText: true,
          content: `模型编号 ${arg} 超出范围（共 ${models.length} 个预设模型）。`,
        });
        return { handled: true, command: '/model', ok: false };
      }
      targetModelId = picked.id;
      displayLabel = `${picked.name} (${picked.id})`;
    } else {
      const lower = arg.toLowerCase();
      const picked = models.find(
        (m) =>
          m.id.toLowerCase() === lower ||
          m.name.toLowerCase().includes(lower) ||
          (Array.isArray(m.aliases) && m.aliases.some((a) => a.toLowerCase() === lower))
      );
      if (picked) {
        targetModelId = picked.id;
        displayLabel = `${picked.name} (${picked.id})`;
      }
    }

    this.store.setSession(openid, { model: targetModelId });
    await this.sendReply({
      openid,
      msgId,
      forceText: true,
      content: `已切换模型为：${displayLabel}`,
    });
    return { handled: true, command: '/model', model: targetModelId };
  }

  async _dispatchToAntigravity({ openid, msgId, promptBody, attachments = [] }) {
    const behavior = this.getBehavior();
    const session = this.store.getSession(openid);
    const model = session?.model || this.config.antigravity.defaultModel || 'flash';
    const reasoningLevel =
      session?.reasoningLevel || this.config.antigravity.defaultReasoningLevel || 'medium';
    const targetProject = this.resolveTargetProject();
    const defaultProjectId = targetProject.id || '';
    const projectLabel = targetProject.name;

    // Permission preset locks on the session's first turn
    const lockedPresetId = session?.lockedPermissionPreset || this.getPermissionPreset().id;
    const preset = resolvePermissionPreset(lockedPresetId);

    let conversationId = session?.conversationId || null;
    let title = session?.title || null;
    let projectId = session?.projectId || projectLabel;

    const promptSections = [
      behavior.channelContextPrompt,
      `[QQ私聊消息 | openid=${openid} | msg_id=${msgId} | reasoning=${reasoningLevel} | permission=${preset.id}${behavior.sessionFolderPath ? ` | workspace=${behavior.sessionFolderPath}` : ''}]`,
    ];
    if (attachments.length > 0) {
      promptSections.push(formatAttachmentsBlock(attachments));
    }
    promptSections.push(promptBody);
    const formattedPrompt = promptSections.join('\n');

    let baselineStep = -1;
    try {
      if (conversationId) {
        baselineStep = this.antigravity.getLatestStepIndex(conversationId);
        await this.antigravity.sendUserMessage({
          conversationId,
          content: formattedPrompt,
          model,
        });
      } else {
        const titlePrefix = this.config.antigravity.conversationTitlePrefix || '[QQ] ';
        const pendingTitle = session?.pendingTitle;
        const shortSnippet = promptBody.replace(/\s+/g, ' ').slice(0, 32);
        title = pendingTitle || `${titlePrefix}${shortSnippet}`;
        projectId = projectLabel;

        const created = await this.antigravity.createConversation({
          prompt: formattedPrompt,
          model,
          title,
          projectId: defaultProjectId || undefined,
          profile: preset.profile,
          tags: ['qq-bridge', 'c2c'],
        });
        conversationId = created.conversationId;
      }

      this.store.setSession(openid, {
        conversationId,
        title,
        projectId,
        model,
        reasoningLevel,
        lockedPermissionPreset: preset.id,
        pendingTitle: null,
        lastMsgId: msgId,
      });
      this._recordLog(
        'info',
        'sys',
        'dispatch',
        openid,
        `投递至对话 ${toShortId(conversationId)}（模型=${model}/${reasoningLevel}，权限=${preset.id}）`
      );
    } catch (err) {
      this._recordLog('error', 'sys', 'dispatch_failed', openid, `投递失败：${err.message}`);
      this.logger.error('[qq-bridge] Failed to dispatch message to Antigravity:', err);
      await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: `调用本机 Antigravity 失败：${err.message}`,
      });
      return { handled: true, error: err.message };
    }

    if (this.config.antigravity.autoFallbackReply) {
      const controller = new AbortController();
      this.activeControllers.set(openid, controller);
      try {
        const waitRes = await this.antigravity.waitUntilIdle(conversationId, {
          pollIntervalMs: this.config.antigravity.pollIntervalMs,
          maxWaitMs: this.config.antigravity.maxWaitMs,
          signal: controller.signal,
        });

        if (waitRes.aborted) {
          return { handled: true, conversationId, aborted: true };
        }

        if (!this.store.hasRepliedToMsg(msgId)) {
          const replyText = this.antigravity.readLatestAssistantReply(
            conversationId,
            baselineStep
          );
          if (replyText) {
            await this.sendReply({ openid, msgId, content: replyText });
          } else if (waitRes.timedOut) {
            await this.sendReply({
              openid,
              msgId,
              forceText: true,
              content:
                'Antigravity 仍在处理该任务（耗时较长）。你可以在电脑上的 Antigravity 查看实时进度，或发送 /current 查询、/cancel 中断。',
            });
          }
        }
      } finally {
        if (this.activeControllers.get(openid) === controller) {
          this.activeControllers.delete(openid);
        }
      }
    }

    return { handled: true, conversationId };
  }

  getStatusSnapshot() {
    return {
      ok: true,
      startedAt: this.startedAt,
      mode: this.config.qq.mode,
      sandbox: Boolean(this.config.qq.sandbox),
      allowedOpenIdsCount: (this.config.security?.allowedOpenIds || []).length,
      antigravityConnected: this.antigravity.hasLocalServer,
      sessions: this.store.listSessions(),
      pairing: this.store.getPairingSession(),
      transportStatus: { ...this.transportStatus },
      stats: { ...this.stats },
      recentLogs: [...this.recentLogs].reverse(),
    };
  }
}
