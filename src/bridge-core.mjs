import crypto from 'node:crypto';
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
  saveConfig,
} from './config.mjs';
import { resolveModelQuery } from './model-matcher.mjs';
import { DIRECT_UPLOAD_MAX_BYTES, MAX_QQ_UPLOAD_BYTES, splitMessageChunks } from './qq-api.mjs';

export { resolveModelQuery };

export const HELP_TEXT = [
  '可用指令：',
  '/new [标题]      新建对话，未填则根据聊天内容生成标题',
  '/list            列出 QQ 会话（本工作区）',
  '/list all        列出全部会话夹，回复编号或名字进入',
  '/switch <编号>   切换（引用列表消息再回编号，编号不会过期）',
  '/switch <id>     按列表行尾那个 6 位 id 切换，例如 /switch e716f0',
  '/model <名字>    查看或切换模型（编号、模糊关键词或完整模型 id）',
  '/current         显示当前对话',
  '/help            显示本帮助',
].join('\n');

export function toShortId(conversationId) {
  return String(conversationId || '')
    .replace(/-/g, '')
    .slice(0, 6)
    .toLowerCase();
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

const INTERNAL_QQ_TOOLS = new Set([
  'mcp_qq-bridge_qq-bridge-mcp_qq_reply_message',
  'mcp_qq-bridge_qq-bridge-mcp_qq_send_file',
  'mcp_qq-bridge_qq-bridge-mcp_qq_get_status',
]);

function truncatePreview(text, maxLen = 280) {
  const s = String(text ?? '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen)}…（已截断，共 ${s.length} 字）`;
}

function formatToolApprovalSummary(toolName, args = {}) {
  if (!args || typeof args !== 'object') {
    return '参数：（无）';
  }
  if (toolName === 'run_command') {
    const lines = [];
    if (args.toolSummary) lines.push(`摘要：${truncatePreview(args.toolSummary, 100)}`);
    if (args.CommandLine) lines.push(`命令：${truncatePreview(args.CommandLine, 320)}`);
    if (args.BypassSandbox) lines.push('注意：请求绕过沙箱 (BypassSandbox=true)');
    return lines.length > 0 ? lines.join('\n') : '命令：（空）';
  }
  if (toolName === 'write_file' || toolName === 'edit_file') {
    const lines = [];
    if (args.Path) lines.push(`文件：${args.Path}`);
    if (typeof args.Content === 'string') {
      lines.push(`写入长度：${args.Content.length} 字符`);
    } else if (typeof args.Replacement === 'string') {
      lines.push(`替换长度：${args.Replacement.length} 字符`);
    }
    return lines.length > 0 ? lines.join('\n') : '参数：（无）';
  }
  if (toolName === 'call_mcp_tool') {
    const server = args.ServerName || 'unknown';
    const tool = args.ToolName || 'unknown';
    return `MCP：${server} / ${tool}`;
  }
  if (toolName === 'search_web') {
    return `搜索：${truncatePreview(args.query || '', 180)}`;
  }
  try {
    return `参数：${truncatePreview(JSON.stringify(args), 240)}`;
  } catch {
    return '参数：（无法序列化）';
  }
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

    this.pendingAttachments = new Map(); // openid -> { attachments: [], lastMsgId, timer }
    this.replyBuffers = new Map(); // openid -> { parts: [], msgId, timer, waiters: [] }
    this.activeWatchers = new Map(); // conversationId -> AbortController
    this._agentReplySeqByMsg = new Map(); // msgId -> count of agent/manual replies
    this.pendingApprovals = new Map(); // approvalId -> pending entry
    this._lastApprovalByOpenId = new Map(); // openid -> approvalId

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
        this.recentLogs.push(JSON.parse(line));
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
   * Hot-reload behavior, allowlist, and model settings immediately without restarting.
   */
  reloadConfig(nextConfig) {
    if (!nextConfig) return;
    this.config = nextConfig;
    const b = this.getBehavior();
    const a = this.getApprovalConfig();
    this._recordLog(
      'info',
      'sys',
      'config_reloaded',
      null,
      `配置已热更新（跨会话推送=${b.allowOtherSessionsPush ? '开' : '关'}，附件合并=${b.attachmentMergeWindowMs}ms，字数上限=${b.maxReplyChars}，远程审批=${a.enabled ? '开' : '关'}）`
    );
  }

  getBehavior() {
    const b = this.config.behavior || {};
    return {
      allowOtherSessionsPush: b.allowOtherSessionsPush !== false,
      attachmentMergeWindowMs:
        typeof b.attachmentMergeWindowMs === 'number'
          ? Math.max(0, b.attachmentMergeWindowMs)
          : 10000,
      autoProcessAttachmentsOnTimeout: b.autoProcessAttachmentsOnTimeout !== false,
      maxReplyChars: typeof b.maxReplyChars === 'number' ? Math.max(0, b.maxReplyChars) : 1500,
      replyAggregateSilenceMs:
        typeof b.replyAggregateSilenceMs === 'number'
          ? Math.max(0, b.replyAggregateSilenceMs)
          : 1500,
      channelContextPrompt:
        typeof b.channelContextPrompt === 'string' && b.channelContextPrompt.trim().length > 0
          ? b.channelContextPrompt
          : DEFAULT_CHANNEL_CONTEXT_PROMPT,
      sessionFolderPath:
        String(b.sessionFolderPath || '').trim() || DEFAULT_SESSION_FOLDER_PATH,
    };
  }

  getApprovalConfig() {
    const a = this.config.approval || {};
    const tools = Array.isArray(a.tools)
      ? a.tools.map((t) => String(t || '').trim()).filter(Boolean)
      : ['run_command'];
    const rawTimeout = Number(a.timeoutSec);
    const timeoutSec = Number.isFinite(rawTimeout)
      ? Math.min(280, Math.max(15, Math.floor(rawTimeout)))
      : 120;
    return {
      enabled: a.enabled === true,
      onlyActiveQQSession: a.onlyActiveQQSession !== false,
      tools,
      timeoutSec,
      onTimeout: a.onTimeout === 'ask' ? 'ask' : 'deny',
    };
  }

  _isApprovalToolMatched(toolName, tools) {
    if (!toolName || INTERNAL_QQ_TOOLS.has(toolName)) return false;
    if (!Array.isArray(tools) || tools.length === 0) return false;
    return tools.some((pattern) => {
      const p = String(pattern || '').trim();
      if (!p) return false;
      if (p === '*' || p === toolName) return true;
      if (p.startsWith('re:')) {
        try {
          return new RegExp(p.slice(3)).test(toolName);
        } catch {
          return false;
        }
      }
      return false;
    });
  }

  _generateApprovalId() {
    for (let i = 0; i < 20; i += 1) {
      const id = crypto.randomBytes(2).toString('hex').toUpperCase();
      if (!this.pendingApprovals.has(id)) return id;
    }
    return `${Date.now().toString(36).slice(-4).toUpperCase()}`;
  }

  resolveApprovalTargetOpenId({ conversationId, rootConversationId } = {}) {
    const sessions = Object.entries(this.store.listSessions());
    const targetIds = new Set([conversationId, rootConversationId].filter(Boolean));

    if (targetIds.size > 0) {
      for (const [openid, info] of sessions) {
        if (info?.conversationId && targetIds.has(info.conversationId) && this.isAuthorized(openid)) {
          return openid;
        }
      }
    }

    const approval = this.getApprovalConfig();
    if (approval.onlyActiveQQSession) {
      return null;
    }

    const allowed = this.config.security?.allowedOpenIds || [];
    if (allowed.length > 0) return allowed[0];

    const sorted = sessions
      .filter(([openid]) => this.isAuthorized(openid))
      .sort((a, b) => String(b[1].updatedAt || '').localeCompare(String(a[1].updatedAt || '')));
    return sorted[0]?.[0] || null;
  }

  _cleanupPendingApproval(approvalId) {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) return null;
    if (entry.timer) clearTimeout(entry.timer);
    this.pendingApprovals.delete(approvalId);
    if (this._lastApprovalByOpenId.get(entry.openid) === approvalId) {
      this._lastApprovalByOpenId.delete(entry.openid);
      // Point to another still-pending approval for the same user, if any
      const remaining = [...this.pendingApprovals.values()]
        .filter((e) => e.openid === entry.openid)
        .sort((a, b) => b.createdAt - a.createdAt);
      if (remaining[0]) {
        this._lastApprovalByOpenId.set(entry.openid, remaining[0].id);
      }
    }
    return entry;
  }

  getPendingApprovalsSnapshot() {
    return [...this.pendingApprovals.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((e) => ({
        id: e.id,
        openid: e.openid,
        conversationId: e.conversationId || null,
        toolName: e.toolName,
        summary: e.summary,
        createdAt: new Date(e.createdAt).toISOString(),
        expiresAt: new Date(e.expiresAt).toISOString(),
      }));
  }

  /**
   * Handle a PreToolUse remote approval request by notifying QQ and waiting for reply.
   * Returns an Antigravity PreToolUse decision: allow | auto_approve | deny | ask.
   */
  async requestToolApproval({
    toolCall,
    toolName: directToolName,
    args: directArgs,
    conversationId,
    rootConversationId,
    cwd,
    timeoutMs: timeoutMsOverride,
  } = {}) {
    const approval = this.getApprovalConfig();
    if (!approval.enabled) {
      return { decision: 'allow', skipped: true, reason: 'approval_disabled' };
    }

    const toolName = String(directToolName || toolCall?.name || '').trim();
    const args = directArgs || toolCall?.args || {};
    if (!this._isApprovalToolMatched(toolName, approval.tools)) {
      return { decision: 'allow', skipped: true, reason: 'tool_not_matched' };
    }

    const openid = this.resolveApprovalTargetOpenId({ conversationId, rootConversationId });
    if (!openid) {
      return { decision: 'allow', skipped: true, reason: 'no_target_qq_session' };
    }

    const approvalId = this._generateApprovalId();
    const waitMs =
      typeof timeoutMsOverride === 'number' && timeoutMsOverride > 0
        ? timeoutMsOverride
        : approval.timeoutSec * 1000;
    const waitSecLabel =
      waitMs >= 1000 ? `${Math.round(waitMs / 1000)} 秒` : `${Math.round(waitMs)} 毫秒`;
    const now = Date.now();
    const summary = formatToolApprovalSummary(toolName, args);
    const timeoutAction = approval.onTimeout;
    const msgId = this.store.getSession(openid)?.lastMsgId || undefined;

    let resolvePromise;
    const decisionPromise = new Promise((resolve) => {
      resolvePromise = resolve;
    });

    const entry = {
      id: approvalId,
      openid,
      conversationId: conversationId || rootConversationId || null,
      toolName,
      summary,
      createdAt: now,
      expiresAt: now + waitMs,
      timer: null,
      resolve: resolvePromise,
    };

    this.pendingApprovals.set(approvalId, entry);
    this._lastApprovalByOpenId.set(openid, approvalId);

    entry.timer = setTimeout(() => {
      const removed = this._cleanupPendingApproval(approvalId);
      if (!removed) return;
      const reason =
        timeoutAction === 'ask'
          ? `QQ 远程审批 #${approvalId} 超时，已回退到电脑端弹窗确认。`
          : `QQ 远程审批 #${approvalId} 超时，已自动拒绝执行。`;
      this._recordLog('warn', 'sys', 'approval_timeout', openid, reason);
      Promise.resolve(
        this._deliverReply({
          openid,
          msgId,
          forceText: true,
          content: reason,
        })
      ).catch(() => {});
      removed.resolve({
        decision: timeoutAction,
        approvalId,
        timedOut: true,
        reason,
      });
    }, waitMs);

    const promptLines = [
      `【待批准操作 #${approvalId}】`,
      `工具：${toolName}`,
      summary,
    ];
    if (cwd) promptLines.push(`目录：${cwd}`);
    promptLines.push(
      '',
      `请在 ${waitSecLabel} 内回复：`,
      `- 同意（或 y / yes / 1 / 同意 ${approvalId}）`,
      `- 拒绝（或 n / no / 0 / 拒绝 ${approvalId}）`,
      '- 电脑确认（或 ask）',
      `超时将自动${timeoutAction === 'ask' ? '回退到电脑端弹窗确认' : '拒绝执行'}。`
    );

    try {
      await this._deliverReply({
        openid,
        msgId,
        forceText: true,
        content: promptLines.join('\n'),
      });
      this._recordLog(
        'info',
        'sys',
        'approval_requested',
        openid,
        `发起远程审批 #${approvalId}（${toolName}）`
      );
    } catch (err) {
      this._cleanupPendingApproval(approvalId);
      const reason = `发送 QQ 审批提示失败（${err.message}），已按安全策略处理。`;
      this._recordLog('error', 'sys', 'approval_send_failed', openid, reason);
      return {
        decision: timeoutAction,
        approvalId,
        error: err.message,
        reason,
      };
    }

    return decisionPromise;
  }

  async _tryHandleApprovalReply({ openid, msgId, rawContent }) {
    if (!rawContent || this.pendingApprovals.size === 0) return null;

    let action = null;
    let explicitId = null;

    const approveMatch = rawContent.match(
      /^(同意|允许|批准|执行|确认|ok|yes|y|1)(?:\s+#?([a-z0-9]{4,8}))?$/i
    );
    const denyMatch = !approveMatch
      ? rawContent.match(/^(拒绝|不同意|取消|拦截|阻止|否|no|n|0)(?:\s+#?([a-z0-9]{4,8}))?$/i)
      : null;
    const askMatch =
      !approveMatch && !denyMatch
        ? rawContent.match(/^(电脑确认|转电脑|桌面确认|弹窗|ask)(?:\s+#?([a-z0-9]{4,8}))?$/i)
        : null;

    if (approveMatch) {
      action = 'auto_approve';
      explicitId = approveMatch[2] ? approveMatch[2].toUpperCase() : null;
    } else if (denyMatch) {
      action = 'deny';
      explicitId = denyMatch[2] ? denyMatch[2].toUpperCase() : null;
    } else if (askMatch) {
      action = 'ask';
      explicitId = askMatch[2] ? askMatch[2].toUpperCase() : null;
    } else {
      return null;
    }

    let targetId = null;
    if (explicitId) {
      const candidate = this.pendingApprovals.get(explicitId);
      if (candidate && candidate.openid === openid) {
        targetId = explicitId;
      }
    } else {
      const lastId = this._lastApprovalByOpenId.get(openid);
      if (lastId && this.pendingApprovals.has(lastId)) {
        targetId = lastId;
      }
    }

    if (!targetId) return null;

    const entry = this._cleanupPendingApproval(targetId);
    if (!entry) return null;

    const labelMap = {
      auto_approve: `已批准 #${entry.id}（${entry.toolName}），继续执行。`,
      deny: `已拒绝 #${entry.id}（${entry.toolName}），已阻止执行。`,
      ask: `已将 #${entry.id}（${entry.toolName}）转交电脑端弹窗确认。`,
    };
    const reasonMap = {
      auto_approve: `用户已在 QQ 批准操作 #${entry.id}。`,
      deny: `用户已在 QQ 拒绝操作 #${entry.id}。`,
      ask: `用户选择在电脑端确认操作 #${entry.id}。`,
    };

    const remainingCount = [...this.pendingApprovals.values()].filter(
      (e) => e.openid === openid
    ).length;
    const suffix = remainingCount > 0 ? `\n（另有 ${remainingCount} 条待审批操作）` : '';

    this._recordLog(
      'info',
      'sys',
      'approval_decision',
      openid,
      `审批 #${entry.id} -> ${action}（${entry.toolName}）`
    );

    entry.resolve({
      decision: action,
      approvalId: entry.id,
      decidedBy: openid,
      reason: reasonMap[action],
    });

    await this._deliverReply({
      openid,
      msgId,
      forceText: true,
      content: `${labelMap[action]}${suffix}`,
    });

    return {
      handled: true,
      command: 'approval',
      approvalId: entry.id,
      decision: action,
    };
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

  _recordAgentReply(msgId) {
    if (!msgId) return;
    const prev = this._agentReplySeqByMsg.get(msgId) || 0;
    this._agentReplySeqByMsg.set(msgId, prev + 1);
    if (this._agentReplySeqByMsg.size > 500) {
      const oldestKey = this._agentReplySeqByMsg.keys().next().value;
      if (oldestKey) this._agentReplySeqByMsg.delete(oldestKey);
    }
  }

  _getAgentReplySeq(msgId) {
    if (!msgId) return 0;
    return this._agentReplySeqByMsg.get(msgId) || 0;
  }

  _abortConversationWatcher(conversationId) {
    if (!conversationId) return;
    const prev = this.activeWatchers.get(conversationId);
    if (prev) {
      prev.abort();
      this.activeWatchers.delete(conversationId);
    }
  }

  _readProgress(conversationId, baselineStep) {
    if (typeof this.antigravity.readTranscriptProgress === 'function') {
      return this.antigravity.readTranscriptProgress(conversationId, baselineStep);
    }
    const text = this.antigravity.readLatestAssistantReply(conversationId, baselineStep);
    return {
      lastUserStep: baselineStep,
      latestReply: text ? { stepIndex: baselineStep + 1, content: text } : null,
      pendingTaskIds: [],
      lastTaskFinishedStep: -1,
    };
  }

  /**
   * Send a reply immediately to a QQ C2C user (public entry: counts as an agent/manual reply).
   * Respects `behavior.maxReplyChars`: when exceeded (and not forceText),
   * sends the full reply as a `.md` file without truncation.
   */
  async sendReply({ openid, content, msgId, forceText = false }) {
    const text = String(content ?? '').trim();
    if (!text) return { sent: 0, sentMsgId: null, sentAsFile: false };
    if (msgId) this._recordAgentReply(msgId);
    return this._deliverReply({ openid, content: text, msgId, forceText });
  }

  async _deliverReply({ openid, content, msgId, forceText = false }) {
    const text = String(content ?? '').trim();
    if (!text) return { sent: 0, sentMsgId: null, sentAsFile: false };

    const { maxReplyChars } = this.getBehavior();

    if (
      !forceText &&
      maxReplyChars > 0 &&
      text.length > maxReplyChars &&
      typeof this.qqApi.sendC2CFile === 'function'
    ) {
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
      }
    }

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
   * Enqueue a reply through the reply aggregation silence window.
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
      this.store.markMsgReplied(effectiveMsgId);
      this._recordAgentReply(effectiveMsgId);
    }

    const { replyAggregateSilenceMs } = this.getBehavior();
    if (replyAggregateSilenceMs <= 0) {
      return this._deliverReply({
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
      const res = await this._deliverReply({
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

    if (this.replyBuffers.has(targetOpenId)) {
      await this._flushReplyBuffer(targetOpenId);
    }

    let fileName;
    let resolvedType = fileType;
    let absPath;
    let fileSize = null;

    if (filePath) {
      absPath = path.resolve(filePath);
      if (!fs.existsSync(absPath)) {
        const err = `文件不存在：${absPath}`;
        this._recordLog('error', 'out', 'send_file_failed', targetOpenId, err);
        throw new Error(err);
      }
      const stat = fs.statSync(absPath);
      if (!stat.isFile()) {
        const err = `目标不是文件：${absPath}`;
        this._recordLog('error', 'out', 'send_file_failed', targetOpenId, err);
        throw new Error(err);
      }
      fileName = path.basename(absPath);
      fileSize = stat.size;
      if (fileSize <= 0) {
        const err = `不能发送空文件（0 字节）：${fileName}`;
        this._recordLog('error', 'out', 'send_file_failed', targetOpenId, err);
        throw new Error(err);
      }
      if (fileSize > MAX_QQ_UPLOAD_BYTES) {
        const mb = (fileSize / (1024 * 1024)).toFixed(2);
        const maxMb = (MAX_QQ_UPLOAD_BYTES / (1024 * 1024)).toFixed(0);
        const err = `文件 ${fileName}（${mb} MB）超过 QQ 官方机器人单文件上限（${maxMb} MB）`;
        this._recordLog('error', 'out', 'send_file_failed', targetOpenId, err);
        throw new Error(err);
      }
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
        filePath: absPath,
        fileName,
        caption,
        msgId: effectiveMsgId,
        msgSeq,
      });
      const finalType = res?.effectiveFileType || resolvedType;
      const uploadMode =
        res?.uploadMode ||
        (url ? 'url' : fileSize !== null && fileSize > DIRECT_UPLOAD_MAX_BYTES ? 'chunked' : 'direct');
      if (effectiveMsgId) {
        this.store.markMsgReplied(effectiveMsgId);
        this._recordAgentReply(effectiveMsgId);
      }
      this._recordLog(
        'info',
        'out',
        'send_file',
        targetOpenId,
        `发送附件 ${fileName} (type=${finalType}, mode=${uploadMode}${fileSize !== null ? `, ${(fileSize / (1024 * 1024)).toFixed(2)} MB` : ''})`
      );
      return {
        ok: true,
        sentMsgId: res?.id || null,
        fileName,
        fileType: finalType,
        fileSize,
        uploadMode,
      };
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

    // Pairing command: /pair <CODE>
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
        this._recordLog('info', 'sys', 'pairing_ok', openid, `配对成功并加入白名单`);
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
        content: `配对失败（${res.reason === 'expired' ? '配对码已过期' : '配对码无效'}），请在电脑 Antigravity 的 QQ Bridge 控制台重新开启绑定窗口。`,
      });
      return { handled: true, command: '/pair', paired: false };
    }

    // One-tap 2-minute owner claim window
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
        content: `你的 QQ user_openid：\n${openid}\n\n请将其填入 config.json 的 security.allowedOpenIds 中（或在控制台使用一键认主绑定）。`,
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
          content: `当前尚未配置白名单（allowedOpenIds 为空）。\n你的 user_openid 为：${openid}\n请在电脑上将该 OpenID 加入白名单，或在控制台开启一键认主绑定。`,
        });
      }
      return { ignored: true, reason: 'unauthorized', openid };
    }

    // Pending remote tool approval replies take precedence over commands / list replies
    const approvalResult = await this._tryHandleApprovalReply({ openid, msgId, rawContent });
    if (approvalResult) {
      return approvalResult;
    }

    // Pure-attachment messages go through the attachment merge window
    if (!rawContent && attachments.length > 0) {
      return this._handleAttachmentOnlyMessage({ openid, msgId, attachments });
    }

    // Built-in slash commands
    if (rawContent === '/help') {
      await this.sendReply({ openid, msgId, forceText: true, content: HELP_TEXT });
      return { handled: true, command: '/help' };
    }
    if (rawContent === '/current' || rawContent === '/status') {
      return this._handleCurrent({ openid, msgId });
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
    if (session?.conversationId) {
      this._abortConversationWatcher(session.conversationId);
    }

    if (title) {
      if (this.antigravity.hasLocalServer) {
        try {
          const created = await this.antigravity.createConversation({
            prompt: '',
            model,
            title,
            projectId: defaultProjectId || undefined,
            tags: ['qq-bridge', 'c2c'],
          });
          const convId = created.conversationId;
          this.store.setSession(openid, {
            conversationId: convId,
            title,
            projectId: projectLabel,
            model,
            pendingTitle: null,
          });
          this._recordLog(
            'info',
            'sys',
            'new_conversation',
            openid,
            `新建对话 "${title}" (${toShortId(convId)})`
          );
          await this.sendReply({
            openid,
            msgId,
            forceText: true,
            content: `已新建对话：${title}  ${toShortId(convId)}\n项目：${projectLabel}\n直接发送消息即可开始对话。`,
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
        pendingTitle: title,
      });
      await this.sendReply({
        openid,
        msgId,
        forceText: true,
        content: `已准备好新建对话「${title}」（默认项目：${projectLabel}），下一条消息将自动创建。`,
      });
      return { handled: true, command: '/new' };
    }

    this.store.setSession(openid, {
      conversationId: null,
      title: null,
      projectId: projectLabel,
      pendingTitle: null,
    });
    await this.sendReply({
      openid,
      msgId,
      forceText: true,
      content: `已重置当前对话。下一条消息将在默认项目（${projectLabel}）中新建对话，并根据你的聊天内容自动生成标题。`,
    });
    return { handled: true, command: '/new' };
  }

  async _handleCurrent({ openid, msgId }) {
    const session = this.store.getSession(openid);
    const model = session?.model || this.config.antigravity.defaultModel || 'flash';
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
      `- 运行状态：${runState}`,
      `- 当前模型：${model}`,
    ];
    await this.sendReply({ openid, msgId, forceText: true, content: lines.join('\n') });
    return { handled: true, command: '/current' };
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

      const prevConvId = this.store.getSession(openid)?.conversationId;
      if (prevConvId) this._abortConversationWatcher(prevConvId);
      this.store.setSession(openid, {
        conversationId: picked.id,
        title: picked.title,
        projectId: picked.projectId || '默认工作区',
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

    const prevConvId = this.store.getSession(openid)?.conversationId;
    if (prevConvId) this._abortConversationWatcher(prevConvId);
    this.store.setSession(openid, {
      conversationId: matched.id,
      title: matched.title,
      projectId: matched.projectId || '默认工作区',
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

    if (!arg) {
      const lines = [`当前模型：${currentModel}`, '', '可选模型档位：'];
      models.forEach((m, idx) => {
        const mark = m.id === currentModel ? ' [当前]' : '';
        lines.push(`${idx + 1}. ${m.name} (${m.id})${mark}`);
      });
      lines.push('');
      lines.push(
        '切换模型：/model <编号|关键词|完整模型id>（支持周期表代号与中英文模糊匹配，如 fl / 氢 / 碳 / 氖高 / 氦；未指定强度默认中）'
      );
      await this.sendReply({ openid, msgId, forceText: true, content: lines.join('\n') });
      return { handled: true, command: '/model' };
    }

    let targetModelId = arg;
    let displayLabel = arg;
    let fuzzyMatched = false;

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
      const resolved = resolveModelQuery(arg, models);
      if (resolved.status === 'matched') {
        targetModelId = resolved.model.id;
        displayLabel = `${resolved.model.name} (${resolved.model.id})`;
        fuzzyMatched = Boolean(resolved.fuzzy);
      } else if (resolved.status === 'custom') {
        targetModelId = resolved.modelId;
        displayLabel = resolved.modelId;
        fuzzyMatched = Boolean(resolved.fuzzy);
      } else if (resolved.status === 'ambiguous') {
        const lines = [`"${arg}" 匹配到多个模型，请发送编号或更精确的关键词：`];
        resolved.candidates.forEach((m) => {
          const idx = models.findIndex((item) => item.id === m.id) + 1;
          lines.push(`${idx}. ${m.name} (${m.id})`);
        });
        await this.sendReply({ openid, msgId, forceText: true, content: lines.join('\n') });
        return { handled: true, command: '/model', ok: false, ambiguous: true };
      } else {
        const lines = [`未找到与 "${arg}" 匹配的模型，可选档位：`];
        models.forEach((m, idx) => {
          lines.push(`${idx + 1}. ${m.name} (${m.id})`);
        });
        lines.push('也可直接输入完整模型 ID（如 gemini-3.8-flash-high）。');
        await this.sendReply({ openid, msgId, forceText: true, content: lines.join('\n') });
        return { handled: true, command: '/model', ok: false };
      }
    }

    this.store.setSession(openid, { model: targetModelId });
    await this.sendReply({
      openid,
      msgId,
      forceText: true,
      content: fuzzyMatched
        ? `已模糊匹配并切换模型为：${displayLabel}`
        : `已切换模型为：${displayLabel}`,
    });
    return { handled: true, command: '/model', model: targetModelId, fuzzy: fuzzyMatched };
  }

  async _dispatchToAntigravity({ openid, msgId, promptBody, attachments = [] }) {
    const behavior = this.getBehavior();
    const session = this.store.getSession(openid);
    const model = session?.model || this.config.antigravity.defaultModel || 'flash';
    const targetProject = this.resolveTargetProject();
    const defaultProjectId = targetProject.id || '';
    const projectLabel = targetProject.name;

    let conversationId = session?.conversationId || null;
    let title = session?.title || null;
    let projectId = session?.projectId || projectLabel;

    const promptSections = [promptBody];
    if (attachments.length > 0) {
      promptSections.push(formatAttachmentsBlock(attachments));
    }
    promptSections.push(
      '---',
      `[QQ私聊消息 | openid=${openid} | msg_id=${msgId}${behavior.sessionFolderPath ? ` | workspace=${behavior.sessionFolderPath}` : ''}]`,
      behavior.channelContextPrompt
    );
    const formattedPrompt = promptSections.join('\n');

    let baselineStep = -1;
    try {
      if (conversationId) {
        this._abortConversationWatcher(conversationId);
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
          tags: ['qq-bridge', 'c2c'],
        });
        conversationId = created.conversationId;
      }

      this.store.setSession(openid, {
        conversationId,
        title,
        projectId,
        model,
        pendingTitle: null,
        lastMsgId: msgId,
      });
      this._recordLog(
        'info',
        'sys',
        'dispatch',
        openid,
        `投递至对话 ${toShortId(conversationId)}（模型=${model}）`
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
      const watcher = new AbortController();
      this._abortConversationWatcher(conversationId);
      this.activeWatchers.set(conversationId, watcher);

      const pollIntervalMs = this.config.antigravity.pollIntervalMs;
      const maxWaitMs = this.config.antigravity.maxWaitMs;
      const deadline = Date.now() + maxWaitMs;
      let lastForwardedStep = baselineStep;
      let agentSeqSnapshot = this._getAgentReplySeq(msgId);
      let didSendAnyReply = false;
      let sawPendingTask = false;
      let loggedPendingWatch = false;
      let postTaskIdleChecks = 0;
      let timedOut = false;

      try {
        while (!watcher.signal.aborted) {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            timedOut = true;
            break;
          }

          const waitRes = await this.antigravity.waitUntilIdle(conversationId, {
            pollIntervalMs,
            maxWaitMs: remainingMs,
            signal: watcher.signal,
          });
          if (watcher.signal.aborted || waitRes.aborted) {
            break;
          }

          const progress = this._readProgress(conversationId, baselineStep);
          const currentAgentSeq = this._getAgentReplySeq(msgId);
          const agentManuallyRepliedThisTurn = currentAgentSeq > agentSeqSnapshot;
          agentSeqSnapshot = currentAgentSeq;

          if (progress.latestReply && progress.latestReply.stepIndex > lastForwardedStep) {
            if (!agentManuallyRepliedThisTurn) {
              await this._deliverReply({
                openid,
                msgId,
                content: progress.latestReply.content,
              });
              didSendAnyReply = true;
            }
            lastForwardedStep = progress.latestReply.stepIndex;
          }

          const pendingIds = Array.isArray(progress.pendingTaskIds)
            ? progress.pendingTaskIds
            : [];
          if (pendingIds.length > 0) {
            sawPendingTask = true;
            postTaskIdleChecks = 0;
            if (waitRes.timedOut) {
              timedOut = true;
              break;
            }
            if (!loggedPendingWatch) {
              loggedPendingWatch = true;
              this._recordLog(
                'info',
                'sys',
                'background_task_watch',
                openid,
                `检测到后台任务未完成（${pendingIds.join(', ')}），继续等待完成通知并转发后续结果`
              );
            }
            continue;
          }

          // Background task just emitted completion SYSTEM_MESSAGE before follow-up PLANNER_RESPONSE wrote out
          const awaitingFollowup =
            (progress.lastTaskFinishedStep ?? -1) > lastForwardedStep &&
            !agentManuallyRepliedThisTurn &&
            !waitRes.timedOut;
          if (awaitingFollowup && postTaskIdleChecks < 3) {
            postTaskIdleChecks += 1;
            continue;
          }

          if (waitRes.timedOut) {
            timedOut = true;
          }
          break;
        }

        const finalManualReply = this._getAgentReplySeq(msgId) > agentSeqSnapshot;
        if (timedOut && !watcher.signal.aborted && !finalManualReply) {
          if (!didSendAnyReply) {
            await this._deliverReply({
              openid,
              msgId,
              forceText: true,
              content:
                'Antigravity 仍在处理该任务（耗时较长）。你可以在电脑上的 Antigravity 查看实时进度，或发送 /current 查询。',
            });
          } else if (sawPendingTask) {
            await this._deliverReply({
              openid,
              msgId,
              forceText: true,
              content:
                '后台任务等待超时，后续结果暂未自动回传。可在电脑上的 Antigravity 查看，或发送 /current 查询。',
            });
          }
        }
      } finally {
        if (this.activeWatchers.get(conversationId) === watcher) {
          this.activeWatchers.delete(conversationId);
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
      pendingApprovals: this.getPendingApprovalsSnapshot(),
      transportStatus: { ...this.transportStatus },
      stats: { ...this.stats },
      recentLogs: [...this.recentLogs].reverse(),
    };
  }
}
