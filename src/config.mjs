import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PLUGIN_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_CHANNEL_CONTEXT_PROMPT =
  '[渠道：QQ] 你在和 QQ 上的用户对话，对方在手机上，看不到这台电脑的屏幕和文件系统。不要让他去"打开某个路径"或"看某个文件"。需要给他看东西时，直接发送：图片或视频会显示成照片/视频，其他文件会作为附件发过去。回复尽量简短，适合手机阅读。少使用markdown语法，用户无法渲染';

export const DEFAULT_SESSION_FOLDER_PATH = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'qq-workspace'
);

export const PERMISSION_PRESETS = [
  {
    id: 'turbo',
    name: '极速（默认）',
    profile: 'turbo',
    description: 'Antigravity 执行命令时不再询问，避免任务停在电脑端等待确认。',
  },
  {
    id: 'auto',
    name: '智能自动',
    profile: 'auto',
    description: '常规操作自动放行，高风险操作再弹出确认。',
  },
  {
    id: 'ask',
    name: '询问确认（可弹提示）',
    profile: 'default',
    description: '执行命令前弹出权限提示，适合验证权限提示回流到手机。',
  },
  {
    id: 'readonly',
    name: '只读安全',
    profile: 'readonly',
    description: '仅允许查看和分析，禁止修改文件或执行写入命令。',
  },
];

export const DEFAULT_MODELS = [
  { id: 'flash', name: 'Flash（均衡快速）', aliases: ['flash', '快速', '均衡'] },
  { id: 'pro', name: 'Pro（深度推理）', aliases: ['pro', '专业', '深度'] },
  { id: 'flash_lite', name: 'Flash Lite（极速轻量）', aliases: ['flash_lite', 'lite', '轻量'] },
];

export const DEFAULT_CONFIG = {
  qq: {
    appId: '',
    clientSecret: '',
    botUin: '',
    mode: 'webhook', // 'webhook' | 'websocket'
    sandbox: false,
    webhook: {
      host: '127.0.0.1',
      port: 18765,
      path: '/qq/webhook',
    },
  },
  security: {
    allowedOpenIds: [],
    allowAllWhenEmpty: false,
  },
  permissions: {
    preset: 'turbo', // 'turbo' | 'auto' | 'ask' | 'readonly'
  },
  behavior: {
    allowOtherSessionsPush: true,
    attachmentMergeWindowMs: 10000,
    autoProcessAttachmentsOnTimeout: true,
    maxReplyChars: 1500,
    replyAggregateSilenceMs: 1500,
    channelContextPrompt: DEFAULT_CHANNEL_CONTEXT_PROMPT,
    sessionFolderPath: DEFAULT_SESSION_FOLDER_PATH,
  },
  antigravity: {
    defaultModel: 'flash',
    defaultReasoningLevel: 'medium', // 'low' | 'medium' | 'high'
    projectId: '',
    conversationTitlePrefix: '[QQ] ',
    autoFallbackReply: true,
    pollIntervalMs: 1500,
    maxWaitMs: 240000,
    availableModels: DEFAULT_MODELS,
  },
  ipc: {
    host: '127.0.0.1',
    port: 18766,
  },
};

function deepMerge(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return base;
  }
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      base[key] &&
      typeof base[key] === 'object' &&
      !Array.isArray(base[key])
    ) {
      result[key] = deepMerge(base[key], value);
    } else if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

export function resolveDataDir() {
  if (process.env.QQ_BRIDGE_DATA_DIR) {
    return path.resolve(process.env.QQ_BRIDGE_DATA_DIR);
  }
  const appDataDir =
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity');
  return path.join(appDataDir, 'sidecar_data', 'qq-bridge');
}

export function resolveConfigPath() {
  if (process.env.QQ_BRIDGE_CONFIG) {
    return path.resolve(process.env.QQ_BRIDGE_CONFIG);
  }
  const candidates = [
    path.join(resolveDataDir(), 'config.json'),
    path.join(PLUGIN_ROOT, 'config.json'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[1];
}

export function loadConfig(configPath = resolveConfigPath()) {
  let fileConfig = {};
  if (configPath && fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    fileConfig = JSON.parse(raw);
  }

  const merged = deepMerge(DEFAULT_CONFIG, fileConfig);

  // Environment variable overrides
  if (process.env.QQ_BOT_APP_ID) merged.qq.appId = process.env.QQ_BOT_APP_ID;
  if (process.env.QQ_BOT_CLIENT_SECRET) {
    merged.qq.clientSecret = process.env.QQ_BOT_CLIENT_SECRET;
  }
  if (process.env.QQ_BOT_MODE) merged.qq.mode = process.env.QQ_BOT_MODE;
  if (process.env.QQ_BOT_SANDBOX !== undefined) {
    merged.qq.sandbox = process.env.QQ_BOT_SANDBOX === 'true';
  }
  if (process.env.QQ_WEBHOOK_HOST) merged.qq.webhook.host = process.env.QQ_WEBHOOK_HOST;
  if (process.env.QQ_WEBHOOK_PORT) {
    merged.qq.webhook.port = Number(process.env.QQ_WEBHOOK_PORT);
  }
  if (process.env.QQ_WEBHOOK_PATH) merged.qq.webhook.path = process.env.QQ_WEBHOOK_PATH;
  if (process.env.QQ_ALLOWED_OPENIDS) {
    merged.security.allowedOpenIds = process.env.QQ_ALLOWED_OPENIDS.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (process.env.QQ_ALLOW_ALL_WHEN_EMPTY !== undefined) {
    merged.security.allowAllWhenEmpty = process.env.QQ_ALLOW_ALL_WHEN_EMPTY === 'true';
  }
  if (process.env.QQ_IPC_PORT) {
    merged.ipc.port = Number(process.env.QQ_IPC_PORT);
  }
  if (!merged.antigravity.projectId && process.env.ANTIGRAVITY_PROJECT_ID) {
    merged.antigravity.projectId = process.env.ANTIGRAVITY_PROJECT_ID;
  }
  if (!merged.behavior.sessionFolderPath) {
    merged.behavior.sessionFolderPath = DEFAULT_SESSION_FOLDER_PATH;
  }

  return {
    config: merged,
    configPath,
    dataDir: resolveDataDir(),
  };
}

export function saveConfig(nextConfig, configPath = resolveConfigPath()) {
  const targetPath = configPath || path.join(PLUGIN_ROOT, 'config.json');
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const merged = deepMerge(DEFAULT_CONFIG, nextConfig);
  const tmp = `${targetPath}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, targetPath);
  return { config: merged, configPath: targetPath };
}

export function validateConfig(config) {
  const errors = [];
  if (!config.qq.appId || config.qq.appId === 'YOUR_QQ_BOT_APP_ID') {
    errors.push('Missing qq.appId (or env QQ_BOT_APP_ID).');
  }
  if (!config.qq.clientSecret || config.qq.clientSecret === 'YOUR_QQ_BOT_APP_SECRET') {
    errors.push('Missing qq.clientSecret (or env QQ_BOT_CLIENT_SECRET).');
  }
  if (!['webhook', 'websocket'].includes(config.qq.mode)) {
    errors.push(`Invalid qq.mode "${config.qq.mode}". Must be "webhook" or "websocket".`);
  }
  return errors;
}
