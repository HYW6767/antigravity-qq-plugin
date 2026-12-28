import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  ensureProjectForFolder,
  isHiddenSidecarProject,
  listAntigravityProjects,
} from './antigravity-projects.mjs';
import {
  DEFAULT_CHANNEL_CONTEXT_PROMPT,
  DEFAULT_SESSION_FOLDER_PATH,
  loadConfig,
  PLUGIN_ROOT,
  saveConfig,
  validateConfig,
} from './config.mjs';
import { signWebhookValidation } from './crypto-ed25519.mjs';
import { getQuickFolders, listSubdirectories, pickFolderNative } from './folder-picker.mjs';
import { QQApiClient, splitMessageChunks } from './qq-api.mjs';
import { detectObsidianPrism } from './obsidian-prism-compat.mjs';
import { QQBindManager } from './qq-qr-bind.mjs';
import { StateStore } from './state-store.mjs';
import {
  checkForUpdates,
  readLocalChangelog,
  readLocalVersion,
  REPO_URL,
} from './update-checker.mjs';

let bindManager = new QQBindManager();

export function setBindManagerForTest(customManager) {
  bindManager = customManager;
}

const LOCAL_VERSION_INFO = readLocalVersion(PLUGIN_ROOT);

const SERVER_INFO = {
  name: 'qq-bridge-mcp',
  version: LOCAL_VERSION_INFO.version,
};

const APP_URI = 'ui://qq-bridge/console.html';
const APP_MIME = 'text/html;profile=mcp-app';

const RESOURCES = [
  {
    uri: APP_URI,
    name: 'QQ Bridge Console',
    description:
      'Interactive configuration, permissions, behavior, and diagnostics console for Antigravity QQ Bridge.',
    mimeType: APP_MIME,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
];

const TOOLS = [
  {
    name: 'qq_open_console',
    title: 'QQ Bridge',
    description:
      'Open the interactive QQ Bridge visual console to configure QQ connection, permissions preset, behavior settings, OpenID allowlist, and live diagnostics.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'QQ Bridge' },
          { type: 'global', title: 'QQ Bridge' },
        ],
      },
    },
  },
  {
    name: 'qq_reply_message',
    description:
      'Proactively send a text message to a QQ C2C user (use ONLY for mid-task progress updates during long tasks or cross-session notifications from desktop conversations; normal final replies in a QQ conversation are automatically mirrored from your final Antigravity chat response).',
    inputSchema: {
      type: 'object',
      properties: {
        openid: {
          type: 'string',
          description:
            'QQ user_openid from [QQ私聊消息] header (optional when pushing from a desktop session if a default QQ user is configured).',
        },
        content: {
          type: 'string',
          description: 'Concise plain-text reply to send to the QQ user.',
        },
        msg_id: {
          type: 'string',
          description: 'Optional passive reply msg_id from [QQ私聊消息] header.',
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'qq_send_file',
    description:
      'Send a local image, video, audio, or any file directly to the QQ user (images/videos display inline; other files send as attachments).',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: 'Absolute path to a local file on this computer to send.',
        },
        url: {
          type: 'string',
          description: 'Optional public HTTPS URL of the media/file to send instead of file_path.',
        },
        caption: {
          type: 'string',
          description: 'Optional short caption sent along with the file.',
        },
        openid: {
          type: 'string',
          description: 'Optional QQ user_openid (defaults to active/whitelisted owner).',
        },
        msg_id: {
          type: 'string',
          description: 'Optional passive reply msg_id.',
        },
      },
    },
  },
  {
    name: 'qq_get_status',
    description:
      'Get the current status of the local QQ Bridge sidecar, including mode, active sessions, and diagnostics counters.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'qq_app_get_dashboard',
    description: 'App-only tool: load full QQ Bridge dashboard config, live status, and diagnostics.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'qq_app_save_config',
    description:
      'App-only tool: save QQ Bridge connection, permissions, and behavior settings safely and hot-reload the running sidecar immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string' },
        clientSecret: { type: 'string' },
        botUin: { type: 'string' },
        mode: { type: 'string', enum: ['webhook', 'websocket'] },
        sandbox: { type: 'boolean' },
        webhookHost: { type: 'string' },
        webhookPort: { type: 'number' },
        webhookPath: { type: 'string' },
        allowedOpenIds: { type: 'array', items: { type: 'string' } },
        allowAllWhenEmpty: { type: 'boolean' },
        defaultModel: { type: 'string' },
        autoFallbackReply: { type: 'boolean' },
        allowOtherSessionsPush: { type: 'boolean' },
        attachmentMergeWindowMs: { type: 'number' },
        autoProcessAttachmentsOnTimeout: { type: 'boolean' },
        maxReplyChars: { type: 'number' },
        replyAggregateSilenceMs: { type: 'number' },
        channelContextPrompt: { type: 'string' },
        sessionFolderPath: { type: 'string' },
        approvalEnabled: { type: 'boolean' },
        approvalOnlyActiveQQSession: { type: 'boolean' },
        approvalTools: { type: 'array', items: { type: 'string' } },
        approvalTimeoutSec: { type: 'number' },
        approvalOnTimeout: { type: 'string', enum: ['deny', 'ask'] },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'qq_app_clear_session',
    description: 'App-only tool: clear a QQ user bound Antigravity conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        openid: { type: 'string' },
      },
      required: ['openid'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'qq_app_clear_logs',
    description: 'App-only tool: clear channel diagnostics logs.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'qq_app_test_webhook_sign',
    description: 'App-only tool: test Ed25519 op:13 validation signing using saved clientSecret.',
    inputSchema: {
      type: 'object',
      properties: {
        plainToken: { type: 'string' },
        eventTs: { type: 'string' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'qq_app_start_qr_bind',
    description:
      'App-only tool: create an official QQ Open Platform QR bind task so the user can scan with mobile QQ and authorize bot connection directly.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'qq_app_poll_qr_bind',
    description:
      'App-only tool: poll QQ Open Platform QR bind status; when completed, decrypts AppSecret locally, saves config, and hot-reloads the sidecar.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
      },
      required: ['taskId'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'qq_app_pick_folder',
    description: 'App-only tool: open the native OS folder chooser dialog and return the selected directory path.',
    inputSchema: {
      type: 'object',
      properties: {
        initialPath: { type: 'string' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'qq_app_list_dirs',
    description: 'App-only tool: list subdirectories or drive roots for the inline folder browser.',
    inputSchema: {
      type: 'object',
      properties: {
        dirPath: { type: 'string' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'qq_app_start_pairing',
    description:
      'App-only tool: start a 2-minute one-tap owner claim window and 10-minute /pair code for whitelist OpenID binding.',
    inputSchema: {
      type: 'object',
      properties: {
        claimMode: { type: 'boolean' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'qq_app_cancel_pairing',
    description: 'App-only tool: cancel any active whitelist owner claim or pairing session.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'qq_app_check_update',
    description:
      'App-only tool: check GitHub for a newer version of QQ Bridge and return release notes.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
];

function resolveAppHtmlPath() {
  if (process.env.QQ_BRIDGE_APP_HTML) {
    return path.resolve(process.env.QQ_BRIDGE_APP_HTML);
  }
  return path.join(PLUGIN_ROOT, 'dist', 'console.html');
}

function readAppHtml() {
  const htmlPath = resolveAppHtmlPath();
  if (!fs.existsSync(htmlPath)) {
    throw new Error(
      `UI bundle not found at ${htmlPath}. Run "npm run build:ui" first.`
    );
  }
  return fs.readFileSync(htmlPath, 'utf8');
}

async function fetchSidecarStatus(config) {
  const ipcBase = `http://${config.ipc.host}:${config.ipc.port}`;
  try {
    const res = await fetch(`${ipcBase}/ipc/status`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) {
      return { running: false, error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    return { running: true, ...data };
  } catch (err) {
    return { running: false, error: err.message };
  }
}

function readPersistedLogs(dataDir) {
  const logPath = path.join(dataDir, 'diagnostics.jsonl');
  if (!fs.existsSync(logPath)) return [];
  try {
    return fs
      .readFileSync(logPath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-200)
      .map((line) => JSON.parse(line))
      .reverse();
  } catch {
    return [];
  }
}

async function buildDashboardData() {
  const { config, configPath, dataDir } = loadConfig();
  const sidecar = await fetchSidecarStatus(config);
  const validationErrors = validateConfig(config);

  let sessions = sidecar.sessions;
  let pairing = sidecar.pairing || null;
  if (!sessions || !pairing) {
    const store = new StateStore(path.join(dataDir, 'state.json'));
    if (!sessions) sessions = store.listSessions();
    if (!pairing) pairing = store.getPairingSession();
  }

  const recentLogs =
    Array.isArray(sidecar.recentLogs) && sidecar.running
      ? sidecar.recentLogs
      : readPersistedLogs(dataDir);

  const stats = sidecar.stats || {
    received: recentLogs.filter((l) => l.direction === 'in').length,
    sent: recentLogs.filter((l) => l.direction === 'out' && l.level !== 'error').length,
    failed: recentLogs.filter((l) => l.level === 'error').length,
  };

  const hasSecret =
    Boolean(config.qq.clientSecret) &&
    config.qq.clientSecret !== 'YOUR_QQ_BOT_APP_SECRET';
  const hasAppId =
    Boolean(config.qq.appId) && config.qq.appId !== 'YOUR_QQ_BOT_APP_ID';

  return {
    version: LOCAL_VERSION_INFO.version,
    repoUrl: REPO_URL,
    changelog: readLocalChangelog(PLUGIN_ROOT),
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    configPath,
    dataDir,
    validationErrors,
    defaultChannelContextPrompt: DEFAULT_CHANNEL_CONTEXT_PROMPT,
    defaultSessionFolderPath: DEFAULT_SESSION_FOLDER_PATH,
    antigravityProjects: listAntigravityProjects({ includeSidecars: false }),
    obsidianPrism: detectObsidianPrism(),
    quickFolders: getQuickFolders(
      config.behavior?.sessionFolderPath || DEFAULT_SESSION_FOLDER_PATH
    ),
    config: {
      appId: hasAppId ? config.qq.appId : '',
      botUin: config.qq.botUin || '',
      hasSecret,
      mode: config.qq.mode,
      sandbox: Boolean(config.qq.sandbox),
      webhookHost: config.qq.webhook.host,
      webhookPort: config.qq.webhook.port,
      webhookPath: config.qq.webhook.path,
      allowedOpenIds: config.security.allowedOpenIds || [],
      allowAllWhenEmpty: Boolean(config.security.allowAllWhenEmpty),
      defaultModel: config.antigravity.defaultModel || 'flash',
      autoFallbackReply: Boolean(config.antigravity.autoFallbackReply),
      ipcPort: config.ipc.port,
      allowOtherSessionsPush: config.behavior?.allowOtherSessionsPush !== false,
      attachmentMergeWindowMs:
        typeof config.behavior?.attachmentMergeWindowMs === 'number'
          ? config.behavior.attachmentMergeWindowMs
          : 10000,
      autoProcessAttachmentsOnTimeout:
        config.behavior?.autoProcessAttachmentsOnTimeout !== false,
      maxReplyChars:
        typeof config.behavior?.maxReplyChars === 'number'
          ? config.behavior.maxReplyChars
          : 1500,
      replyAggregateSilenceMs:
        typeof config.behavior?.replyAggregateSilenceMs === 'number'
          ? config.behavior.replyAggregateSilenceMs
          : 1500,
      channelContextPrompt:
        config.behavior?.channelContextPrompt || DEFAULT_CHANNEL_CONTEXT_PROMPT,
      sessionFolderPath:
        config.behavior?.sessionFolderPath || DEFAULT_SESSION_FOLDER_PATH,
      approvalEnabled: config.approval?.enabled === true,
      approvalOnlyActiveQQSession: config.approval?.onlyActiveQQSession !== false,
      approvalTools: Array.isArray(config.approval?.tools)
        ? config.approval.tools
        : ['run_command'],
      approvalTimeoutSec:
        typeof config.approval?.timeoutSec === 'number'
          ? Math.min(280, Math.max(15, Math.floor(config.approval.timeoutSec)))
          : 120,
      approvalOnTimeout: config.approval?.onTimeout === 'ask' ? 'ask' : 'deny',
    },
    sidecar: {
      running: Boolean(sidecar.running),
      error: sidecar.error || null,
      startedAt: sidecar.startedAt || null,
      mode: sidecar.mode || config.qq.mode,
      antigravityConnected: Boolean(sidecar.antigravityConnected),
      transportStatus: sidecar.transportStatus || {
        state: 'offline',
        detail: sidecar.running ? 'Sidecar 需要更新重启以同步在线状态' : 'Sidecar 未启动',
        botUsername: null,
      },
      stats,
      recentLogs,
      pendingApprovals: Array.isArray(sidecar.pendingApprovals) ? sidecar.pendingApprovals : [],
    },
    pairing,
    sessions,
  };
}

function writeMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

export async function handleToolCall(name, args = {}) {
  const { config, configPath, dataDir } = loadConfig();
  const ipcBase = `http://${config.ipc.host}:${config.ipc.port}`;
  const callerConversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || '';

  if (name === 'qq_open_console' || name === 'qq_app_get_dashboard') {
    const dashboard = await buildDashboardData();
    const summaryText = [
      `QQ Bridge Console (${dashboard.config.mode} mode)`,
      `Sidecar: ${dashboard.sidecar.running ? 'running' : 'offline'}`,
      `Allowlist: ${dashboard.config.allowedOpenIds.length}`,
      `Sessions: ${Object.keys(dashboard.sessions || {}).length}`,
    ].join(' | ');
    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: dashboard,
    };
  }

  if (name === 'qq_app_save_config') {
    const next = structuredClone(config);
    if (!next.behavior) next.behavior = {};

    if (typeof args.appId === 'string') next.qq.appId = args.appId.trim();
    if (typeof args.clientSecret === 'string' && args.clientSecret.trim().length > 0) {
      next.qq.clientSecret = args.clientSecret.trim();
    }
    if (typeof args.botUin === 'string') next.qq.botUin = args.botUin.trim();
    if (args.mode === 'webhook' || args.mode === 'websocket') next.qq.mode = args.mode;
    if (typeof args.sandbox === 'boolean') next.qq.sandbox = args.sandbox;
    if (typeof args.webhookHost === 'string' && args.webhookHost.trim()) {
      next.qq.webhook.host = args.webhookHost.trim();
    }
    if (typeof args.webhookPort === 'number' && Number.isFinite(args.webhookPort)) {
      next.qq.webhook.port = Math.max(1, Math.min(65535, Math.floor(args.webhookPort)));
    }
    if (typeof args.webhookPath === 'string' && args.webhookPath.trim()) {
      const p = args.webhookPath.trim();
      next.qq.webhook.path = p.startsWith('/') ? p : `/${p}`;
    }
    if (Array.isArray(args.allowedOpenIds)) {
      next.security.allowedOpenIds = [
        ...new Set(args.allowedOpenIds.map((s) => String(s).trim()).filter(Boolean)),
      ];
    }
    if (typeof args.allowAllWhenEmpty === 'boolean') {
      next.security.allowAllWhenEmpty = args.allowAllWhenEmpty;
    }
    if (typeof args.defaultModel === 'string' && args.defaultModel.trim()) {
      next.antigravity.defaultModel = args.defaultModel.trim();
    }
    if (typeof args.autoFallbackReply === 'boolean') {
      next.antigravity.autoFallbackReply = args.autoFallbackReply;
    }

    // Behavior (all hot-reloaded live!)
    if (typeof args.allowOtherSessionsPush === 'boolean') {
      next.behavior.allowOtherSessionsPush = args.allowOtherSessionsPush;
    }
    if (
      typeof args.attachmentMergeWindowMs === 'number' &&
      Number.isFinite(args.attachmentMergeWindowMs)
    ) {
      next.behavior.attachmentMergeWindowMs = Math.max(
        0,
        Math.floor(args.attachmentMergeWindowMs)
      );
    }
    if (typeof args.autoProcessAttachmentsOnTimeout === 'boolean') {
      next.behavior.autoProcessAttachmentsOnTimeout = args.autoProcessAttachmentsOnTimeout;
    }
    if (typeof args.maxReplyChars === 'number' && Number.isFinite(args.maxReplyChars)) {
      next.behavior.maxReplyChars = Math.max(0, Math.floor(args.maxReplyChars));
    }
    if (
      typeof args.replyAggregateSilenceMs === 'number' &&
      Number.isFinite(args.replyAggregateSilenceMs)
    ) {
      next.behavior.replyAggregateSilenceMs = Math.max(
        0,
        Math.floor(args.replyAggregateSilenceMs)
      );
    }
    if (typeof args.channelContextPrompt === 'string') {
      next.behavior.channelContextPrompt = args.channelContextPrompt.trim();
    }
    if (!next.approval || typeof next.approval !== 'object') {
      next.approval = {
        enabled: false,
        onlyActiveQQSession: true,
        tools: ['run_command'],
        timeoutSec: 120,
        onTimeout: 'deny',
      };
    }
    if (typeof args.approvalEnabled === 'boolean') {
      next.approval.enabled = args.approvalEnabled;
    }
    if (typeof args.approvalOnlyActiveQQSession === 'boolean') {
      next.approval.onlyActiveQQSession = args.approvalOnlyActiveQQSession;
    }
    if (Array.isArray(args.approvalTools)) {
      next.approval.tools = args.approvalTools
        .map((t) => String(t || '').trim())
        .filter(Boolean);
    }
    if (typeof args.approvalTimeoutSec === 'number' && Number.isFinite(args.approvalTimeoutSec)) {
      next.approval.timeoutSec = Math.min(280, Math.max(15, Math.floor(args.approvalTimeoutSec)));
    }
    if (args.approvalOnTimeout === 'ask' || args.approvalOnTimeout === 'deny') {
      next.approval.onTimeout = args.approvalOnTimeout;
    }
    if (typeof args.sessionFolderPath === 'string') {
      next.behavior.sessionFolderPath = args.sessionFolderPath.trim();
      if (next.behavior.sessionFolderPath) {
        try {
          const ensured = ensureProjectForFolder(next.behavior.sessionFolderPath);
          if (ensured?.id && (!next.antigravity.projectId || isHiddenSidecarProject(next.antigravity.projectId))) {
            next.antigravity.projectId = ensured.id;
          }
        } catch {
          // Non-fatal
        }
      }
    }
    if (isHiddenSidecarProject(next.antigravity.projectId)) {
      next.antigravity.projectId = '';
    }

    const saved = saveConfig(next, configPath);

    // Hot-reload running sidecar immediately (no restart needed!)
    let hotReloaded = false;
    try {
      const reloadRes = await fetch(`${ipcBase}/ipc/reload-config`, {
        method: 'POST',
        signal: AbortSignal.timeout(2000),
      });
      hotReloaded = reloadRes.ok;
    } catch {
      // Sidecar offline; config will apply on next start
    }

    const dashboard = await buildDashboardData();
    return {
      content: [{ type: 'text', text: `Saved config to ${saved.configPath}` }],
      structuredContent: {
        saved: true,
        hotReloaded,
        savedPath: saved.configPath,
        ...dashboard,
      },
    };
  }

  if (name === 'qq_app_clear_session') {
    const openid = String(args.openid || '').trim();
    if (!openid) {
      return {
        content: [{ type: 'text', text: 'openid is required' }],
        isError: true,
      };
    }
    let clearedVia = 'store';
    try {
      const res = await fetch(`${ipcBase}/ipc/clear-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ openid }),
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) clearedVia = 'ipc';
    } catch {
      const store = new StateStore(path.join(dataDir, 'state.json'));
      store.clearConversation(openid);
    }
    const dashboard = await buildDashboardData();
    return {
      content: [{ type: 'text', text: `Cleared session for ${openid} (${clearedVia})` }],
      structuredContent: dashboard,
    };
  }

  if (name === 'qq_app_clear_logs') {
    try {
      await fetch(`${ipcBase}/ipc/diagnostics/clear`, {
        method: 'POST',
        signal: AbortSignal.timeout(2000),
      });
    } catch {
      const logPath = path.join(dataDir, 'diagnostics.jsonl');
      if (fs.existsSync(logPath)) {
        fs.writeFileSync(logPath, '', 'utf8');
      }
    }
    const dashboard = await buildDashboardData();
    return {
      content: [{ type: 'text', text: 'Cleared diagnostics logs.' }],
      structuredContent: dashboard,
    };
  }

  if (name === 'qq_app_test_webhook_sign') {
    const secret = config.qq.clientSecret;
    if (!secret || secret === 'YOUR_QQ_BOT_APP_SECRET') {
      return {
        content: [{ type: 'text', text: '请先填写并保存有效的 AppSecret（clientSecret）' }],
        structuredContent: { ok: false, error: 'clientSecret 未配置' },
        isError: true,
      };
    }
    const plainToken = String(args.plainToken || 'AntigravityTestToken');
    const eventTs = String(args.eventTs || Math.floor(Date.now() / 1000));
    const signature = signWebhookValidation(eventTs, plainToken, secret);
    return {
      content: [{ type: 'text', text: 'Ed25519 op:13 validation signature generated.' }],
      structuredContent: {
        ok: true,
        plain_token: plainToken,
        event_ts: eventTs,
        signature,
      },
    };
  }

  if (name === 'qq_app_start_qr_bind') {
    try {
      const task = await bindManager.start();
      return {
        content: [{ type: 'text', text: `QQ Open Platform QR bind task created (${task.taskId}).` }],
        structuredContent: {
          ok: true,
          taskId: task.taskId,
          connectUrl: task.connectUrl,
          createdAt: task.createdAt,
        },
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `创建 QQ 开放平台扫码任务失败：${err.message}` }],
        structuredContent: { ok: false, error: err.message },
        isError: true,
      };
    }
  }

  if (name === 'qq_app_poll_qr_bind') {
    const taskId = String(args.taskId || '').trim();
    if (!taskId) {
      return {
        content: [{ type: 'text', text: 'taskId is required' }],
        structuredContent: { ok: false, error: 'taskId is required' },
        isError: true,
      };
    }
    try {
      const result = await bindManager.poll(taskId);
      if (result.status === 'completed') {
        const next = structuredClone(config);
        next.qq.appId = result.appId;
        next.qq.clientSecret = result.clientSecret;
        // QQ Open Platform OpenClaw QR-authorized bots connect via official WebSocket Gateway
        // so the bot immediately goes ONLINE without requiring a public HTTPS webhook tunnel.
        next.qq.mode = 'websocket';
        const saved = saveConfig(next, configPath);

        let hotReloaded = false;
        try {
          const reloadRes = await fetch(`${ipcBase}/ipc/reload-config`, {
            method: 'POST',
            signal: AbortSignal.timeout(2500),
          });
          hotReloaded = reloadRes.ok;
        } catch {
          // Sidecar offline; will load on next start
        }

        const dashboard = await buildDashboardData();
        return {
          content: [
            {
              type: 'text',
              text: `QQ Open Platform QR authorization completed for AppID ${result.appId}.`,
            },
          ],
          structuredContent: {
            ok: true,
            status: 'completed',
            appId: result.appId,
            hotReloaded,
            savedPath: saved.configPath,
            dashboard,
          },
        };
      }

      return {
        content: [{ type: 'text', text: `QR bind status: ${result.status}` }],
        structuredContent: {
          ok: true,
          status: result.status,
        },
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `查询扫码状态失败：${err.message}` }],
        structuredContent: { ok: false, status: 'error', error: err.message },
        isError: true,
      };
    }
  }

  if (name === 'qq_app_pick_folder') {
    try {
      const selectedPath = await pickFolderNative(
        args.initialPath || config.behavior?.sessionFolderPath || ''
      );
      if (!selectedPath) {
        return {
          content: [{ type: 'text', text: 'Folder selection cancelled.' }],
          structuredContent: { ok: true, cancelled: true, path: null },
        };
      }
      return {
        content: [{ type: 'text', text: `Selected folder: ${selectedPath}` }],
        structuredContent: { ok: true, cancelled: false, path: selectedPath },
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `打开文件夹选择器失败：${err.message}` }],
        structuredContent: { ok: false, error: err.message },
        isError: true,
      };
    }
  }

  if (name === 'qq_app_list_dirs') {
    try {
      const listing = listSubdirectories(args.dirPath || '');
      return {
        content: [{ type: 'text', text: `Listed ${listing.entries.length} folders.` }],
        structuredContent: { ok: true, ...listing },
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `读取目录失败：${err.message}` }],
        structuredContent: { ok: false, error: err.message },
        isError: true,
      };
    }
  }

  if (name === 'qq_app_start_pairing') {
    const claimMode = args.claimMode !== false;
    let pairing = null;
    try {
      const res = await fetch(`${ipcBase}/ipc/pairing/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ claimMode }),
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        const data = await res.json();
        pairing = data.pairing;
      }
    } catch {
      const store = new StateStore(path.join(dataDir, 'state.json'));
      pairing = store.createPairingSession(10 * 60 * 1000, { claimMode });
    }
    const dashboard = await buildDashboardData();
    return {
      content: [{ type: 'text', text: `Pairing session started: ${pairing?.code}` }],
      structuredContent: {
        ...dashboard,
        pairing,
      },
    };
  }

  if (name === 'qq_app_cancel_pairing') {
    try {
      await fetch(`${ipcBase}/ipc/pairing/cancel`, {
        method: 'POST',
        signal: AbortSignal.timeout(2500),
      });
    } catch {
      const store = new StateStore(path.join(dataDir, 'state.json'));
      store.cancelPairing();
    }
    const dashboard = await buildDashboardData();
    return {
      content: [{ type: 'text', text: 'Pairing session cancelled.' }],
      structuredContent: dashboard,
    };
  }

  if (name === 'qq_app_check_update') {
    const result = await checkForUpdates({ pluginRoot: PLUGIN_ROOT });
    const summary = result.ok
      ? result.hasUpdate
        ? `Update available: v${result.latestVersion} (current v${result.currentVersion})`
        : `Up to date: v${result.currentVersion}`
      : `Update check failed: ${result.error}`;
    return {
      content: [{ type: 'text', text: summary }],
      structuredContent: result,
    };
  }

  if (name === 'qq_get_status') {
    const sidecar = await fetchSidecarStatus(config);
    if (!sidecar.running) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: false,
                error: `Cannot reach QQ Bridge sidecar at ${ipcBase}: ${sidecar.error}`,
              },
              null,
              2
            ),
          },
        ],
        isError: true,
      };
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(sidecar, null, 2) }],
    };
  }

  if (name === 'qq_send_file') {
    const filePath = args.file_path;
    const url = args.url;
    const caption = args.caption || '';
    const openid = args.openid;
    const msgId = args.msg_id;

    if (!filePath && !url) {
      return {
        content: [{ type: 'text', text: 'file_path or url is required.' }],
        isError: true,
      };
    }

    try {
      const res = await fetch(`${ipcBase}/ipc/send-file`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          openid,
          filePath,
          url,
          caption,
          msgId,
          callerConversationId,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      const sizeText =
        typeof data.fileSize === 'number'
          ? `, ${(data.fileSize / (1024 * 1024)).toFixed(2)} MB`
          : '';
      const modeText = data.uploadMode ? `, mode=${data.uploadMode}` : '';
      return {
        content: [
          {
            type: 'text',
            text: `File "${data.fileName}" sent to QQ user (type=${data.fileType}${sizeText}${modeText}).`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `Failed to send file to QQ: ${err.message}` }],
        isError: true,
      };
    }
  }

  if (name === 'qq_reply_message') {
    const openid = args.openid;
    const content = args.content;
    const msgId = args.msg_id;

    if (!content) {
      return {
        content: [{ type: 'text', text: 'content is required.' }],
        isError: true,
      };
    }

    try {
      const res = await fetch(`${ipcBase}/ipc/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ openid, content, msgId, callerConversationId }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      return {
        content: [
          {
            type: 'text',
            text: data.sentAsFile
              ? `Reply sent as Markdown file "${data.fileName}" to QQ.`
              : `Reply sent to QQ (${data.sent || 1} message(s)).`,
          },
        ],
      };
    } catch (ipcErr) {
      if (
        openid &&
        config.qq.appId &&
        config.qq.clientSecret &&
        config.qq.appId !== 'YOUR_QQ_BOT_APP_ID'
      ) {
        try {
          const qqApi = new QQApiClient({
            appId: config.qq.appId,
            clientSecret: config.qq.clientSecret,
            sandbox: config.qq.sandbox,
          });
          const chunks = splitMessageChunks(content);
          for (let i = 0; i < chunks.length; i += 1) {
            await qqApi.sendC2CMessage({
              openid,
              content: chunks[i],
              msgId,
              msgSeq: i + 1,
            });
          }
          return {
            content: [
              {
                type: 'text',
                text: `Reply sent directly via QQ OpenAPI (${chunks.length} chunk(s); sidecar IPC unavailable: ${ipcErr.message}).`,
              },
            ],
          };
        } catch (directErr) {
          return {
            content: [
              {
                type: 'text',
                text: `Failed to send QQ reply (IPC: ${ipcErr.message}; Direct API: ${directErr.message})`,
              },
            ],
            isError: true,
          };
        }
      }

      return {
        content: [
          {
            type: 'text',
            text: `Failed to send QQ reply via sidecar IPC: ${ipcErr.message}`,
          },
        ],
        isError: true,
      };
    }
  }

  return {
    content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    isError: true,
  };
}

export async function handleRequest(msg) {
  const { id, method, params } = msg;

  if (id === undefined || id === null) {
    return null;
  }

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: RESOURCES } };
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri !== APP_URI) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown resource URI: ${uri}` },
        };
      }
      const html = readAppHtml();
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: APP_URI,
              mimeType: APP_MIME,
              text: html,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        },
      };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }

    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments);
      return { jsonrpc: '2.0', id, result };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err?.message || 'Internal error' },
    };
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isMain) {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      Promise.resolve(handleRequest(msg)).then((res) => {
        if (res) writeMessage(res);
      });
    } catch {
      // Ignore non-JSON lines
    }
  });
}
