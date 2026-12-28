import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import qrcode from 'qrcode-generator';
import pluginLogoUrl from '../assets/logo.png';
import { renderChangelogHtml } from './markdown.js';

const app = new App({ name: 'QQ Bridge Console', version: '1.0.0' }, {});

const initialHostTheme =
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light';

let state = {
  tab: 'config', // 'config' | 'behavior' | 'sessions' | 'diagnostics' | 'about'
  connectMode: 'qr', // 'qr' | 'manual'
  logFilter: 'all', // 'all' | 'in' | 'out' | 'error'
  hostTheme: initialHostTheme,
  dashboard: null,
  busy: false,
  toast: null, // { kind: 'ok' | 'err' | 'warn' | 'info', text: string }
  signResult: null,
  canOpenLinks: false,
  updateCheck: {
    loading: false,
    result: null,
  },
  qrBind: {
    status: 'idle', // 'idle' | 'loading' | 'pending' | 'completed' | 'expired' | 'error'
    taskId: null,
    connectUrl: null,
    appId: null,
    error: null,
  },
  folderBrowser: {
    open: false,
    loading: false,
    currentPath: '',
    parentPath: null,
    entries: [],
    isRootList: true,
    error: null,
  },
};

let qrPollTimer = null;
let pairPollTimer = null;
let lastFocusSyncAt = 0;
let lastRenderedTab = null;

const ICONS = {
  message:
    '<path d="M4.25 11.25C4.25 7.15 7.72 4 12 4C16.28 4 19.75 7.15 19.75 11.25C19.75 15.35 16.28 18.5 12 18.5C10.86 18.5 9.78 18.28 8.8 17.88L4.9 19.55L5.88 15.9C4.85 14.62 4.25 13 4.25 11.25Z"/><path d="M12 7.8C12.32 9.55 13.35 10.58 15.1 10.9C13.35 11.22 12.32 12.25 12 14C11.68 12.25 10.65 11.22 8.9 10.9C10.65 10.58 11.68 9.55 12 7.8Z" fill="currentColor" stroke="none"/>',
  refresh:
    '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>',
  qr: '<rect width="5" height="5" x="3" y="3" rx="1"/><rect width="5" height="5" x="16" y="3" rx="1"/><rect width="5" height="5" x="3" y="16" rx="1"/><path d="M21 16h-3a2 2 0 0 0-2 2v3"/><path d="M21 21v.01"/><path d="M12 7v3a2 2 0 0 1-2 2H7"/><path d="M3 12h.01"/><path d="M12 3h.01"/><path d="M12 16v.01"/><path d="M16 12h1"/><path d="M21 12v.01"/><path d="M12 21v-1"/>',
  key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
  sliders:
    '<line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="10" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="8" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="12" y2="3"/><line x1="2" x2="6" y1="14" y2="14"/><line x1="10" x2="14" y1="8" y2="8"/><line x1="18" x2="22" y1="16" y2="16"/>',
  users:
    '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  folder:
    '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  'folder-tree':
    '<path d="M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z"/><path d="M20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z"/><path d="M3 5a2 2 0 0 0 2 2h3"/><path d="M3 3v13a2 2 0 0 0 2 2h3"/>',
  'rotate-ccw': '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  'check-circle':
    '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  'alert-circle':
    '<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>',
  sparkles:
    '<path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/><path d="M5 3v4"/><path d="M19 17v4"/><path d="M3 5h4"/><path d="M17 19h4"/>',
  'arrow-up': '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
  'external-link':
    '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  trash:
    '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"/>',
  tag: '<path d="M12 2H2v10l9.29 9.29c.94.94 2.48.94 3.42 0l6.58-6.58c.94-.94.94-2.48 0-3.42L12 2Z"/><path d="M7 7h.01"/>',
};

function icon(name, extraClass = '') {
  const paths = ICONS[name] || '';
  const cls = extraClass ? `icon-svg ${extraClass}` : 'icon-svg';
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

function applyObsidianPrismTheme(prism) {
  const rootEl = document.documentElement;
  if (!rootEl) return;

  const isActive = Boolean(prism && prism.active);
  const effectiveTheme =
    isActive && (prism.themeOverride === 'dark' || prism.themeOverride === 'light')
      ? prism.themeOverride
      : state.hostTheme || 'dark';

  rootEl.dataset.theme = effectiveTheme;
  applyDocumentTheme(effectiveTheme);

  if (isActive) {
    rootEl.setAttribute('data-prism', 'active');
    rootEl.setAttribute('data-prism-palette', prism.palette || 'obsidian');
    rootEl.setAttribute('data-prism-light-preset', prism.lightPreset || 'crystal');
    rootEl.setAttribute('data-prism-accent', prism.accentTone || 'follow');
    rootEl.setAttribute('data-prism-corners', prism.cornerStyle || 'balanced');
    const motion =
      prism.batterySaver || prism.motionLevel === 'off'
        ? 'off'
        : prism.motionLevel || 'standard';
    rootEl.setAttribute('data-prism-motion', motion);
    rootEl.setAttribute('data-prism-ambient', prism.ambientIntensity || '100');
    rootEl.setAttribute('data-prism-ligatures', prism.codeLigatures ? '1' : '0');

    if (prism.uiFontStack) {
      rootEl.style.setProperty('--prism-font-sans', prism.uiFontStack);
    } else {
      rootEl.style.removeProperty('--prism-font-sans');
    }
    if (prism.codeFontStack) {
      rootEl.style.setProperty('--prism-font-mono', prism.codeFontStack);
    } else {
      rootEl.style.removeProperty('--prism-font-mono');
    }
    if (
      prism.uiFontSize === '12px' ||
      prism.uiFontSize === '14px' ||
      prism.uiFontSize === '16px'
    ) {
      rootEl.style.setProperty('--prism-ui-font-size', prism.uiFontSize);
    } else {
      rootEl.style.removeProperty('--prism-ui-font-size');
    }
  } else {
    rootEl.removeAttribute('data-prism');
    rootEl.removeAttribute('data-prism-palette');
    rootEl.removeAttribute('data-prism-light-preset');
    rootEl.removeAttribute('data-prism-accent');
    rootEl.removeAttribute('data-prism-corners');
    rootEl.removeAttribute('data-prism-motion');
    rootEl.removeAttribute('data-prism-ambient');
    rootEl.removeAttribute('data-prism-ligatures');
    rootEl.style.removeProperty('--prism-font-sans');
    rootEl.style.removeProperty('--prism-font-mono');
    rootEl.style.removeProperty('--prism-ui-font-size');
  }
}

function updateDashboardState(dashboard) {
  state.dashboard = dashboard;
  applyObsidianPrismTheme(dashboard?.obsidianPrism);
}

function stopQrPolling() {
  if (qrPollTimer) {
    clearTimeout(qrPollTimer);
    qrPollTimer = null;
  }
}

function stopPairPolling() {
  if (pairPollTimer) {
    clearTimeout(pairPollTimer);
    pairPollTimer = null;
  }
}

function schedulePairPoll() {
  stopPairPolling();
  const p = state.dashboard?.pairing;
  const now = Date.now();
  const active =
    p &&
    !p.pairedOpenId &&
    ((p.claimMode && p.claimExpiresAt > now) || p.expiresAt > now);
  if (!active) return;

  pairPollTimer = setTimeout(async () => {
    try {
      const res = await app.callServerTool({
        name: 'qq_app_get_dashboard',
        arguments: {},
      });
      if (res?.structuredContent) {
        const nextP = res.structuredContent.pairing;
        updateDashboardState(res.structuredContent);
        if (nextP?.pairedOpenId) {
          stopPairPolling();
          setToast(
            'ok',
            `白名单绑定成功！已自动将 ${nextP.pairedOpenId} 加入白名单并关闭认主窗口。`
          );
          return;
        }
        render();
      }
    } catch {
      // ignore transient error
    }
    schedulePairPoll();
  }, 2000);
}

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function makeQrSvg(text) {
  try {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ scalable: true, margin: 1 });
  } catch {
    return '<span class="hint">二维码生成失败</span>';
  }
}

function setToast(kind, text) {
  state.toast = { kind, text };
  render();
}

function formatTime(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

function renderSwitchRow({ name, title, description = '', checked = false }) {
  return `
    <label class="switch-row">
      <div class="switch-copy">
        <span class="setting-title">${esc(title)}</span>
        ${description ? `<p class="hint">${esc(description)}</p>` : ''}
      </div>
      <span class="switch-control">
        <input type="checkbox" name="${esc(name)}" ${checked ? 'checked' : ''} />
        <span class="switch-track"><span class="switch-thumb"></span></span>
      </span>
    </label>
  `;
}

function renderBanner(kind, htmlContent, { dismissId = '' } = {}) {
  const iconName =
    kind === 'ok' ? 'check-circle' : kind === 'err' ? 'alert-circle' : 'alert-circle';
  return `
    <div class="banner ${esc(kind)}">
      <div class="banner-body">
        <span class="banner-icon">${icon(iconName)}</span>
        <div>${htmlContent}</div>
      </div>
      ${
        dismissId
          ? `<button type="button" id="${esc(dismissId)}" class="banner-close" title="关闭提示">${icon('x')}</button>`
          : ''
      }
    </div>
  `;
}

async function callAppTool(name, args = {}) {
  state.busy = true;
  render();
  try {
    const result = await app.callServerTool({ name, arguments: args });
    if (result?.isError) {
      const msg =
        result?.structuredContent?.error ||
        result?.content?.[0]?.text ||
        `Tool ${name} failed`;
      throw new Error(msg);
    }
    return result;
  } finally {
    state.busy = false;
    render();
  }
}

async function refreshDashboard() {
  try {
    const res = await callAppTool('qq_app_get_dashboard', {});
    if (res?.structuredContent) {
      updateDashboardState(res.structuredContent);
      render();
    }
  } catch (err) {
    setToast('err', `刷新失败：${err.message}`);
  }
}

async function syncThemeOnFocus() {
  const now = Date.now();
  if (now - lastFocusSyncAt < 2500 || !state.dashboard) return;
  lastFocusSyncAt = now;
  try {
    const res = await app.callServerTool({
      name: 'qq_app_get_dashboard',
      arguments: {},
    });
    if (res?.structuredContent?.obsidianPrism) {
      state.dashboard.obsidianPrism = res.structuredContent.obsidianPrism;
      applyObsidianPrismTheme(state.dashboard.obsidianPrism);
    }
  } catch {
    // ignore focus sync failure
  }
}

async function handleStartQrBind() {
  stopQrPolling();
  state.qrBind = {
    status: 'loading',
    taskId: null,
    connectUrl: null,
    appId: null,
    error: null,
  };
  render();

  try {
    const res = await app.callServerTool({
      name: 'qq_app_start_qr_bind',
      arguments: {},
    });
    if (res?.isError || !res?.structuredContent?.ok) {
      throw new Error(
        res?.structuredContent?.error ||
          res?.content?.[0]?.text ||
          '创建授权二维码失败'
      );
    }
    const { taskId, connectUrl } = res.structuredContent;
    state.qrBind = {
      status: 'pending',
      taskId,
      connectUrl,
      appId: null,
      error: null,
    };
    render();
    scheduleQrPoll(taskId);
  } catch (err) {
    state.qrBind = {
      status: 'error',
      taskId: null,
      connectUrl: null,
      appId: null,
      error: err.message,
    };
    setToast('err', `获取 QQ 开放平台授权二维码失败：${err.message}`);
  }
}

function scheduleQrPoll(taskId) {
  stopQrPolling();
  qrPollTimer = setTimeout(async () => {
    if (state.qrBind.taskId !== taskId || state.qrBind.status !== 'pending') {
      return;
    }
    try {
      const res = await app.callServerTool({
        name: 'qq_app_poll_qr_bind',
        arguments: { taskId },
      });
      if (state.qrBind.taskId !== taskId) return;

      const data = res?.structuredContent || {};
      if (data.status === 'completed') {
        stopQrPolling();
        state.qrBind = {
          status: 'completed',
          taskId: null,
          connectUrl: null,
          appId: data.appId,
          error: null,
        };
        if (data.dashboard) {
          updateDashboardState(data.dashboard);
        }
        setToast(
          'ok',
          `QQ 开放平台扫码授权成功！已自动加密保存 AppID（${data.appId}）与 AppSecret${data.hotReloaded ? '并立即生效' : ''}。`
        );
        return;
      }

      if (data.status === 'expired') {
        stopQrPolling();
        state.qrBind = {
          ...state.qrBind,
          status: 'expired',
        };
        render();
        return;
      }
    } catch {
      // Transient poll error; keep polling while pending
    }
    scheduleQrPoll(taskId);
  }, 2000);
}

async function handleStartPairing() {
  try {
    const res = await callAppTool('qq_app_start_pairing', { claimMode: true });
    if (res?.structuredContent) {
      updateDashboardState(res.structuredContent);
    }
    setToast(
      'ok',
      '已开启 2 分钟一键认主窗口！现在直接用手机 QQ 给机器人发任意消息即可自动绑定白名单。'
    );
    schedulePairPoll();
  } catch (err) {
    setToast('err', `开启绑定窗口失败：${err.message}`);
  }
}

async function handleCancelPairing() {
  stopPairPolling();
  try {
    const res = await callAppTool('qq_app_cancel_pairing', {});
    if (res?.structuredContent) {
      updateDashboardState(res.structuredContent);
    }
    setToast('ok', '已关闭认主/配对绑定窗口');
  } catch (err) {
    setToast('err', `关闭绑定窗口失败：${err.message}`);
  }
}

async function handleSaveConfig(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const fd = new FormData(form);
  const current = state.dashboard?.config || {};

  const payload = {
    appId: String(fd.get('appId') || '').trim(),
    clientSecret: String(fd.get('clientSecret') || '').trim(),
    mode: String(fd.get('mode') || 'webhook'),
    sandbox: fd.get('sandbox') === 'on',
    webhookHost: String(fd.get('webhookHost') || '127.0.0.1').trim(),
    webhookPort: Number(fd.get('webhookPort') || 18765),
    webhookPath: String(fd.get('webhookPath') || '/qq/webhook').trim(),
    allowedOpenIds: current.allowedOpenIds || [],
    allowAllWhenEmpty: fd.get('allowAllWhenEmpty') === 'on',
    defaultModel: String(fd.get('defaultModel') || 'flash').trim(),
    autoFallbackReply: fd.get('autoFallbackReply') === 'on',
  };

  try {
    const res = await callAppTool('qq_app_save_config', payload);
    if (res?.structuredContent) {
      updateDashboardState(res.structuredContent);
    }
    setToast(
      'ok',
      `连接配置已保存到 ${state.dashboard?.configPath || 'config.json'}${res?.structuredContent?.hotReloaded ? '并已通知 Sidecar 热更新' : '（修改 AppID/Secret/接入模式后请重启 Sidecar 生效）'}`
    );
  } catch (err) {
    setToast('err', `保存失败：${err.message}`);
  }
}

async function handleSaveBehavior(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const fd = new FormData(form);

  const payload = {
    allowOtherSessionsPush: fd.get('allowOtherSessionsPush') === 'on',
    attachmentMergeWindowMs: Math.max(0, Number(fd.get('attachmentMergeWindowMs') ?? 10000)),
    autoProcessAttachmentsOnTimeout: fd.get('autoProcessAttachmentsOnTimeout') === 'on',
    maxReplyChars: Math.max(0, Number(fd.get('maxReplyChars') ?? 1500)),
    replyAggregateSilenceMs: Math.max(0, Number(fd.get('replyAggregateSilenceMs') ?? 1500)),
    channelContextPrompt: String(fd.get('channelContextPrompt') || '').trim(),
    sessionFolderPath: String(fd.get('sessionFolderPath') || '').trim(),
    approvalEnabled: fd.get('approvalEnabled') === 'on',
    approvalOnlyActiveQQSession: fd.get('approvalOnlyActiveQQSession') === 'on',
    approvalTools: fd
      .getAll('approvalTools')
      .map((t) => String(t || '').trim())
      .filter(Boolean),
    approvalTimeoutSec: Math.min(280, Math.max(15, Number(fd.get('approvalTimeoutSec') ?? 120))),
    approvalOnTimeout: fd.get('approvalOnTimeout') === 'ask' ? 'ask' : 'deny',
  };

  try {
    const res = await callAppTool('qq_app_save_config', payload);
    if (res?.structuredContent) {
      updateDashboardState(res.structuredContent);
    }
    const hotMsg = res?.structuredContent?.hotReloaded
      ? '已保存并立即热生效，无需重启！'
      : '已保存到配置文件（Sidecar 启动时将自动加载）。';
    setToast('ok', hotMsg);
  } catch (err) {
    setToast('err', `保存设置失败：${err.message}`);
  }
}

async function handleAddOpenId() {
  const input = document.getElementById('new-openid-input');
  const openid = String(input?.value || '').trim();
  if (!openid) return;
  const existing = state.dashboard?.config?.allowedOpenIds || [];
  const nextList = [...new Set([...existing, openid])];
  try {
    const res = await callAppTool('qq_app_save_config', {
      allowedOpenIds: nextList,
    });
    if (res?.structuredContent) {
      updateDashboardState(res.structuredContent);
    }
    setToast('ok', `已添加白名单并立即生效：${openid}`);
  } catch (err) {
    setToast('err', `添加白名单失败：${err.message}`);
  }
}

async function handleRemoveOpenId(openid) {
  const existing = state.dashboard?.config?.allowedOpenIds || [];
  const nextList = existing.filter((id) => id !== openid);
  try {
    const res = await callAppTool('qq_app_save_config', {
      allowedOpenIds: nextList,
    });
    if (res?.structuredContent) {
      updateDashboardState(res.structuredContent);
    }
    setToast('ok', `已移除白名单并立即生效：${openid}`);
  } catch (err) {
    setToast('err', `移除白名单失败：${err.message}`);
  }
}

async function handleClearSession(openid) {
  try {
    const res = await callAppTool('qq_app_clear_session', { openid });
    if (res?.structuredContent) {
      updateDashboardState(res.structuredContent);
    }
    setToast('ok', `已重置 ${openid} 的对话绑定`);
  } catch (err) {
    setToast('err', `重置失败：${err.message}`);
  }
}

async function handleClearLogs() {
  try {
    const res = await callAppTool('qq_app_clear_logs', {});
    if (res?.structuredContent) {
      updateDashboardState(res.structuredContent);
    }
    setToast('ok', '已清空诊断日志');
  } catch (err) {
    setToast('err', `清空日志失败：${err.message}`);
  }
}

async function handleTestSign() {
  try {
    const res = await callAppTool('qq_app_test_webhook_sign', {});
    state.signResult = res?.structuredContent || null;
    setToast('ok', 'Ed25519 op:13 回调签名自检通过');
  } catch (err) {
    state.signResult = null;
    setToast('err', `签名测试失败：${err.message}`);
  }
}

function applyPickedSessionFolder(folderPath) {
  if (state.dashboard?.config) {
    state.dashboard.config.sessionFolderPath = folderPath;
  }
  const input = document.getElementById('sessionFolderPath');
  if (input) {
    input.value = folderPath;
  }
  state.folderBrowser.open = false;
  setToast(
    'ok',
    folderPath
      ? `已填入会话文件夹：${folderPath}（点「保存设置」即可立即热生效）`
      : '已清空会话文件夹路径（点「保存设置」恢复默认工作区）'
  );
}

async function handlePickFolderNative() {
  const currentVal =
    document.getElementById('sessionFolderPath')?.value ||
    state.dashboard?.config?.sessionFolderPath ||
    '';
  try {
    const res = await callAppTool('qq_app_pick_folder', {
      initialPath: currentVal,
    });
    const data = res?.structuredContent || {};
    if (!data.cancelled && data.path) {
      applyPickedSessionFolder(data.path);
    }
  } catch (err) {
    setToast('err', `打开系统文件夹选择器失败：${err.message}（可改用「面板内浏览」）`);
  }
}

async function loadFolderBrowser(dirPath = '') {
  state.folderBrowser = {
    ...state.folderBrowser,
    open: true,
    loading: true,
    error: null,
  };
  render();
  try {
    const res = await app.callServerTool({
      name: 'qq_app_list_dirs',
      arguments: { dirPath },
    });
    if (res?.isError || !res?.structuredContent?.ok) {
      throw new Error(res?.structuredContent?.error || res?.content?.[0]?.text || '读取目录失败');
    }
    const data = res.structuredContent;
    state.folderBrowser = {
      open: true,
      loading: false,
      currentPath: data.currentPath || '',
      parentPath: data.parentPath,
      entries: data.entries || [],
      isRootList: Boolean(data.isRootList),
      error: null,
    };
  } catch (err) {
    state.folderBrowser = {
      ...state.folderBrowser,
      open: true,
      loading: false,
      error: err.message,
    };
  }
  render();
}

function renderQrConnectCard(d) {
  const cfg = d.config;
  const qr = state.qrBind;
  const hasCredentials = Boolean(cfg.appId && cfg.hasSecret);

  let frameContent = `
    <div class="qr-placeholder">
      ${icon('qr', 'lg')}
      <span class="hint">点击右侧生成<br/>授权二维码</span>
    </div>`;

  if (qr.status === 'loading') {
    frameContent = `
      <div class="qr-placeholder">
        ${icon('refresh', 'lg')}
        <span class="hint">正在向 QQ 开放平台<br/>请求授权二维码…</span>
      </div>`;
  } else if (qr.connectUrl && (qr.status === 'pending' || qr.status === 'expired')) {
    frameContent = `<div class="qr-canvas">${makeQrSvg(qr.connectUrl)}</div>`;
  } else if (qr.status === 'completed' || hasCredentials) {
    frameContent = `
      <div class="qr-placeholder ok">
        ${icon('check-circle', 'lg')}
        <span>已授权连接</span>
      </div>`;
  }

  let statusHtml = '';
  if (qr.status === 'pending') {
    statusHtml = renderBanner(
      'info',
      '<strong>等待手机 QQ 扫码授权…</strong><br/>请用手机 QQ 扫描左侧二维码，直接跳转至 <strong>QQ 开放平台</strong> 选择或创建机器人并确认授权，本机将自动加密接收 AppID 与 AppSecret。'
    );
  } else if (qr.status === 'expired') {
    statusHtml = renderBanner('err', '二维码已过期，请点击下方「重新生成授权二维码」。');
  } else if (qr.status === 'completed') {
    statusHtml = renderBanner(
      'ok',
      `已通过 QQ 开放平台扫码授权连接成功！当前机器人 AppID：<span class="mono">${esc(qr.appId || cfg.appId)}</span>（AppSecret 已 AES-256-GCM 端到端加密写入本地配置）`
    );
  } else if (qr.status === 'error') {
    statusHtml = renderBanner(
      'err',
      `请求 QQ 开放平台失败：${esc(qr.error)}<br/>也可切换到「手动填 AppID 连接」手动填写凭证。`
    );
  } else if (hasCredentials) {
    statusHtml = renderBanner(
      'ok',
      `当前已绑定机器人 AppID：<span class="mono">${esc(cfg.appId)}</span>（AppSecret 已保存）。如需更换机器人，可点击下方重新扫码授权。`
    );
  } else {
    statusHtml = `<p class="hint">手机 QQ 扫码后会直接跳转至 <strong>QQ 开放平台</strong> 手机端授权页，确认后自动加密回传 AppID 与 AppSecret 到本机，全程无需手动复制密钥。</p>`;
  }

  return `
    <div class="card">
      <div class="card-header">
        <h2>${icon('qr')} QQ 开放平台扫码授权连接</h2>
        <p class="hint">使用 QQ 开放平台官方端到端加密绑定流程（AES-256-GCM），密钥仅在本地解密保存，不会经过大模型。</p>
      </div>

      <div class="qr-layout">
        <div class="qr-frame ${qr.status === 'pending' ? 'is-pending' : ''}">${frameContent}</div>
        <div class="stack">
          ${statusHtml}
          <div class="actions">
            <button type="button" id="btn-start-qr-bind" class="btn primary" ${qr.status === 'loading' ? 'disabled' : ''}>
              ${icon('qr')}
              <span>${qr.status === 'pending' ? '刷新授权二维码' : hasCredentials ? '重新扫码更换机器人' : '生成 QQ 开放平台授权二维码'}</span>
            </button>
            ${
              qr.status === 'pending'
                ? '<button type="button" id="btn-cancel-qr-bind" class="btn">取消等待</button>'
                : ''
            }
            ${
              state.canOpenLinks && qr.connectUrl
                ? `<button type="button" id="btn-open-qr-url" class="btn">${icon('external-link')}<span>在浏览器打开授权页</span></button>`
                : state.canOpenLinks
                  ? `<button type="button" id="btn-open-qq-portal" class="btn">${icon('external-link')}<span>打开 QQ 开放平台</span></button>`
                  : ''
            }
          </div>
          <p class="hint">
            如需调整接入模式（Webhook / WebSocket）或手动填写已有 AppID/AppSecret，可切换到上方「手动填 AppID 连接」。
          </p>
        </div>
      </div>
    </div>
  `;
}

function renderManualConfigCard(d) {
  const cfg = d.config;
  const isWebhook = cfg.mode === 'webhook';
  const localUrl = `http://${cfg.webhookHost}:${cfg.webhookPort}${cfg.webhookPath}`;

  return `
    <form id="config-form" class="card">
      <div class="card-header">
        <h2>${icon('key')} 手动填 AppID 连接（QQ 官方机器人）</h2>
        <p class="hint">此表单通过本地应用私有工具直写配置文件，AppSecret 不会发送给大模型。</p>
      </div>

      <div class="grid">
        <div class="field">
          <label for="appId">AppID</label>
          <input id="appId" name="appId" class="input mono" value="${esc(cfg.appId)}" placeholder="在 QQ 开放平台获取" />
        </div>
        <div class="field">
          <label for="clientSecret">
            <span>AppSecret (clientSecret)</span>
            ${cfg.hasSecret ? '<span class="badge ok">已保存</span>' : '<span class="badge warn">未配置</span>'}
          </label>
          <input id="clientSecret" name="clientSecret" type="password" class="input mono" value="" placeholder="${cfg.hasSecret ? '留空表示保持已保存密钥不变' : '输入 AppSecret'}" />
        </div>
      </div>

      <div class="grid">
        <div class="field">
          <label for="mode">事件接收模式</label>
          <select id="mode" name="mode" class="select">
            <option value="webhook" ${isWebhook ? 'selected' : ''}>Webhook（官方推荐，Ed25519 验签）</option>
            <option value="websocket" ${!isWebhook ? 'selected' : ''}>WebSocket（仅限存量 WS 机器人）</option>
          </select>
        </div>
        <div class="field">
          <label for="defaultModel">默认模型档位</label>
          <select id="defaultModel" name="defaultModel" class="select">
            <option value="flash" ${cfg.defaultModel === 'flash' ? 'selected' : ''}>flash（快速均衡）</option>
            <option value="pro" ${cfg.defaultModel === 'pro' ? 'selected' : ''}>pro（深度推理）</option>
            <option value="flash_lite" ${cfg.defaultModel === 'flash_lite' ? 'selected' : ''}>flash_lite（极速轻量）</option>
          </select>
        </div>
      </div>

      <div class="grid ${isWebhook ? '' : 'hidden'}" id="webhook-fields">
        <div class="field">
          <label for="webhookHost">Webhook 监听地址</label>
          <input id="webhookHost" name="webhookHost" class="input mono" value="${esc(cfg.webhookHost)}" />
        </div>
        <div class="field">
          <label for="webhookPort">Webhook 监听端口</label>
          <input id="webhookPort" name="webhookPort" type="number" step="1" class="input mono" value="${esc(cfg.webhookPort)}" />
        </div>
        <div class="field">
          <label for="webhookPath">回调路径</label>
          <input id="webhookPath" name="webhookPath" class="input mono" value="${esc(cfg.webhookPath)}" />
        </div>
      </div>

      ${
        isWebhook
          ? `<div class="code-box mono">本机回调地址：${esc(localUrl)}<br/>公网隧道示例：cloudflared tunnel --url http://${esc(cfg.webhookHost)}:${esc(cfg.webhookPort)}</div>`
          : ''
      }

      <div class="setting-list">
        <div class="setting-row-item">
          ${renderSwitchRow({
            name: 'autoFallbackReply',
            title: '自动同步 Antigravity 最终回复原文到 QQ',
            description: '推荐开启，确保 Antigravity 聊天框与手机 QQ 显示的内容完全一致。',
            checked: Boolean(cfg.autoFallbackReply),
          })}
        </div>
        <div class="setting-row-item">
          ${renderSwitchRow({
            name: 'sandbox',
            title: '使用 QQ 开放平台沙箱环境',
            description: '启用后将请求发送至 sandbox.api.sgroup.qq.com。',
            checked: Boolean(cfg.sandbox),
          })}
        </div>
        <div class="setting-row-item">
          ${renderSwitchRow({
            name: 'allowAllWhenEmpty',
            title: '白名单为空时允许任意私聊',
            description: '不推荐，建议在「白名单与会话」使用一键认主或 /whoami 绑定本人账号。',
            checked: Boolean(cfg.allowAllWhenEmpty),
          })}
        </div>
      </div>

      <div class="actions">
        <button type="submit" class="btn primary" ${state.busy ? 'disabled' : ''}>
          ${icon('check')}<span>保存连接配置</span>
        </button>
        <button type="button" id="btn-test-sign" class="btn" ${state.busy ? 'disabled' : ''}>
          ${icon('shield')}<span>测试 Ed25519 回调签名</span>
        </button>
      </div>

      ${
        state.signResult
          ? `<div class="code-box mono">op:13 签名测试成功：<br/>event_ts=${esc(state.signResult.event_ts)}<br/>signature=${esc(state.signResult.signature.slice(0, 48))}…</div>`
          : ''
      }
    </form>
  `;
}

function renderConfigTab(d) {
  return `
    <div class="stack">
      <div class="mode-switch">
        <button type="button" class="mode-pill ${state.connectMode === 'qr' ? 'active' : ''}" data-connect-mode="qr">
          ${icon('qr')}<span>扫码连接</span>
        </button>
        <button type="button" class="mode-pill ${state.connectMode === 'manual' ? 'active' : ''}" data-connect-mode="manual">
          ${icon('key')}<span>手动填 AppID 连接</span>
        </button>
      </div>
      ${state.connectMode === 'qr' ? renderQrConnectCard(d) : renderManualConfigCard(d)}
    </div>
  `;
}

function renderBehaviorTab(d) {
  const cfg = d.config;
  const approvalTools = Array.isArray(cfg.approvalTools) ? cfg.approvalTools : ['run_command'];
  const pendingApprovals = Array.isArray(d.sidecar?.pendingApprovals)
    ? d.sidecar.pendingApprovals
    : [];
  const toolOptions = [
    { id: 'run_command', label: 'run_command（终端命令）' },
    { id: 'write_file', label: 'write_file（写入文件）' },
    { id: 'edit_file', label: 'edit_file（编辑文件）' },
    { id: 'search_web', label: 'search_web（网页搜索）' },
    { id: 'invoke_subagent', label: 'invoke_subagent（启动子代理）' },
    { id: 'call_mcp_tool', label: 'call_mcp_tool（调用 MCP 工具）' },
  ];

  return `
    <form id="behavior-form" class="stack">
      <div class="card">
        <div class="card-header">
          <h2>${icon('sliders')} 行为设置</h2>
          <p class="hint">通道收到消息后怎么处理。改完点「保存设置」，所有设置立即热生效，无需重启。</p>
        </div>

        <div class="setting-list">
        <div class="setting-row-item">
          ${renderSwitchRow({
            name: 'allowOtherSessionsPush',
            title: '允许其他会话推送到 QQ',
            description:
              '开启后，任何会话都能主动发消息或文件到 QQ——包括你正在电脑上干活、它做完后通知你的情况。关掉则只有 QQ 对话自己那个会话能发。（默认开启）',
            checked: Boolean(cfg.allowOtherSessionsPush),
          })}
        </div>

        <div class="setting-row-item">
          <div class="grid">
            <div class="field">
              <label for="attachmentMergeWindowMs">附件合并窗口（毫秒）</label>
              <input id="attachmentMergeWindowMs" name="attachmentMergeWindowMs" type="number" min="0" step="1" class="input mono" value="${esc(cfg.attachmentMergeWindowMs)}" />
              <p class="hint">用户先发图再打字时，等这么久把它们合成一次提交。填 0 表示不等待。（默认 10000）</p>
            </div>

            <div class="field">
              <label for="replyAggregateSilenceMs">回复聚合静默窗口（毫秒）</label>
              <input id="replyAggregateSilenceMs" name="replyAggregateSilenceMs" type="number" min="0" step="1" class="input mono" value="${esc(cfg.replyAggregateSilenceMs)}" />
              <p class="hint">间隔小于这个值就合并成一条。调大更完整但更慢，调小更快但可能拆成多条。</p>
            </div>
          </div>
        </div>

        <div class="setting-row-item">
          ${renderSwitchRow({
            name: 'autoProcessAttachmentsOnTimeout',
            title: '等不到文字就自动处理附件',
            description: '关掉不是忽略附件，而是等用户说了话再一起回答。',
            checked: Boolean(cfg.autoProcessAttachmentsOnTimeout),
          })}
        </div>

        <div class="setting-row-item">
          <div class="field">
            <label for="maxReplyChars">单条回复字数上限</label>
            <input id="maxReplyChars" name="maxReplyChars" type="number" min="0" step="1" class="input mono" value="${esc(cfg.maxReplyChars)}" />
            <p class="hint">超过就作为 .md 文件发送，不截断。填 0 表示不限制。</p>
          </div>
        </div>

        <div class="setting-row-item">
          <div class="setting-row">
            <label for="channelContextPrompt" class="setting-title">渠道上下文说明</label>
            <button type="button" id="btn-reset-channel-prompt" class="btn sm">
              ${icon('rotate-ccw')}<span>恢复默认</span>
            </button>
          </div>
          <textarea id="channelContextPrompt" name="channelContextPrompt" class="textarea">${esc(cfg.channelContextPrompt)}</textarea>
          <p class="hint">这段话会随每条消息交给 agent。</p>
        </div>

        <div class="setting-row-item">
          <div class="setting-row">
            <label for="sessionFolderPath" class="setting-title">会话文件夹路径</label>
            <div class="actions">
              <button type="button" id="btn-pick-folder-native" class="btn sm primary" ${state.busy ? 'disabled' : ''}>
                ${icon('folder')}<span>选择文件夹</span>
              </button>
              <button type="button" id="btn-toggle-folder-browser" class="btn sm" ${state.busy ? 'disabled' : ''}>
                ${icon('folder-tree')}<span>${state.folderBrowser.open ? '收起目录浏览' : '面板内浏览'}</span>
              </button>
              <button type="button" id="btn-reset-session-folder" class="btn sm">
                ${icon('rotate-ccw')}<span>恢复默认</span>
              </button>
            </div>
          </div>
          <input id="sessionFolderPath" name="sessionFolderPath" class="input mono" value="${esc(cfg.sessionFolderPath)}" placeholder="默认：${esc(d.defaultSessionFolderPath || '')}" />
          ${
            Array.isArray(d.quickFolders) && d.quickFolders.length > 0
              ? `<div class="chips">${d.quickFolders
                  .map(
                    (f) =>
                      `<button type="button" class="quick-folder-chip mono" data-quick-folder="${esc(f.path)}" title="${esc(f.path)}">${icon('folder')}<span>${esc(f.label)}</span></button>`
                  )
                  .join('')}</div>`
              : ''
          }
          ${
            state.folderBrowser.open
              ? `<div class="dir-browser">
                  <div class="dir-browser-header">
                    <span class="mono hint">${state.folderBrowser.currentPath ? esc(state.folderBrowser.currentPath) : '此电脑（选择磁盘分区）'}</span>
                    <div class="actions">
                      ${
                        state.folderBrowser.parentPath !== null && state.folderBrowser.parentPath !== undefined
                          ? `<button type="button" id="btn-dir-up" class="btn sm">${icon('arrow-up')}<span>上级</span></button>`
                          : ''
                      }
                      ${
                        state.folderBrowser.currentPath
                          ? `<button type="button" id="btn-dir-select-current" class="btn sm primary">${icon('check')}<span>选定此文件夹</span></button>`
                          : ''
                      }
                    </div>
                  </div>
                  ${
                    state.folderBrowser.loading
                      ? '<div class="hint">正在读取子目录…</div>'
                      : state.folderBrowser.error
                        ? renderBanner('err', esc(state.folderBrowser.error))
                        : state.folderBrowser.entries.length === 0
                          ? '<div class="hint">当前目录下没有子文件夹，可直接点击右上角「选定此文件夹」。</div>'
                          : `<div class="dir-list">${state.folderBrowser.entries
                              .map(
                                (item) =>
                                  `<button type="button" class="dir-entry mono" data-browse-dir="${esc(item.path)}" title="${esc(item.path)}">${icon('folder')}<span>${esc(item.name)}</span></button>`
                              )
                              .join('')}</div>`
                  }
                </div>`
              : ''
          }
          <p class="hint">支持弹窗选择、面板内点击浏览或一键点选常用目录（新建 QQ 对话将默认落在此目录）。</p>
        </div>
      </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h2>${icon('shield')} QQ 远程审批（PreToolUse 钩子，实验性）</h2>
          <p class="hint">在工具执行前拦截并发送到 QQ，回复「同意 / 拒绝 / 电脑确认」后返回决策；默认关闭。</p>
        </div>

        ${renderBanner(
          'warn',
          '<strong>安全提示：</strong>开启后 QQ 白名单即成为本机执行审批入口，请仅保留本人账号。<code>auto_approve</code> 仅接管默认会弹出询问的调用，仍尊重显式 deny 规则，也不会接管 MCP 首次授权等平台强制弹窗。首次安装后需重载插件以加载 <code>hooks.json</code>。'
        )}

        <div class="setting-list">
          <div class="setting-row-item">
            ${renderSwitchRow({
              name: 'approvalEnabled',
              title: '启用 QQ 远程审批',
              description: '开启后，命中下方工具列表的调用会先推送到 QQ 等待你确认。',
              checked: Boolean(cfg.approvalEnabled),
            })}
          </div>

          <div class="setting-row-item">
            ${renderSwitchRow({
              name: 'approvalOnlyActiveQQSession',
              title: '仅拦截当前 QQ 绑定的对话',
              description: '推荐开启，避免你在电脑上正常干活时频繁往 QQ 发审批消息。',
              checked: cfg.approvalOnlyActiveQQSession !== false,
            })}
          </div>

          <div class="setting-row-item">
            <span class="setting-title">拦截的工具类型</span>
            <div class="approval-tool-grid">
              ${toolOptions
                .map(
                  (t) => `
                <label class="approval-tool-item">
                  <input type="checkbox" name="approvalTools" value="${esc(t.id)}" ${approvalTools.includes(t.id) ? 'checked' : ''} />
                  <span class="mono">${esc(t.label)}</span>
                </label>`
                )
                .join('')}
            </div>
            <p class="hint">插件自身的 QQ 回复/发文件/状态工具始终自动放行，防止死锁。</p>
          </div>

          <div class="setting-row-item">
            <div class="grid">
              <div class="field">
                <label for="approvalTimeoutSec">等待审批超时（秒）</label>
                <input id="approvalTimeoutSec" name="approvalTimeoutSec" type="number" min="15" max="280" step="1" class="input mono" value="${esc(cfg.approvalTimeoutSec ?? 120)}" />
                <p class="hint">范围 15–280 秒（默认 120 秒，预留于钩子 300 秒上限内）。</p>
              </div>
              <div class="field">
                <label for="approvalOnTimeout">超时或通道离线时的默认动作</label>
                <select id="approvalOnTimeout" name="approvalOnTimeout" class="select">
                  <option value="deny" ${cfg.approvalOnTimeout !== 'ask' ? 'selected' : ''}>自动拒绝执行（Fail-closed，推荐）</option>
                  <option value="ask" ${cfg.approvalOnTimeout === 'ask' ? 'selected' : ''}>回退到电脑端弹窗确认</option>
                </select>
                <p class="hint">钩子异常时始终以退出码 0 输出该决策，避免 Antigravity 默认放行。</p>
              </div>
            </div>
          </div>

          ${
            pendingApprovals.length > 0
              ? `<div class="setting-row-item">
                  <span class="setting-title">当前待审批（${pendingApprovals.length}）</span>
                  <div class="session-list">
                    ${pendingApprovals
                      .map(
                        (item) => `
                      <div class="session-item">
                        <div style="min-width:0;flex:1;">
                          <div class="mono"><strong>#${esc(item.id)}</strong> · ${esc(item.toolName)}</div>
                          <div class="hint mono">${esc(item.summary)}</div>
                        </div>
                        <span class="badge warn">等待 QQ 回复</span>
                      </div>`
                      )
                      .join('')}
                  </div>
                </div>`
              : ''
          }
        </div>
      </div>

      <div class="actions">
        <button type="submit" class="btn primary" ${state.busy ? 'disabled' : ''}>
          ${icon('check')}<span>保存设置</span>
        </button>
      </div>
    </form>
  `;
}

function renderSessionsTab(d) {
  const allowlist = d.config.allowedOpenIds || [];
  const sessions = Object.entries(d.sessions || {});
  const pairing = d.pairing;

  const now = Date.now();
  const claimActive = Boolean(
    pairing && pairing.claimMode && pairing.claimExpiresAt > now && !pairing.pairedOpenId
  );
  const codeActive = Boolean(pairing && pairing.expiresAt > now && !pairing.pairedOpenId);
  const pairedDone = Boolean(pairing && pairing.pairedOpenId);
  const botName = d.sidecar.transportStatus?.botUsername || '机器人';

  let pairingStatusHtml = '<p class="hint">未开启绑定窗口时，陌生人的私聊会被自动拦截。</p>';
  if (pairedDone) {
    pairingStatusHtml = renderBanner(
      'ok',
      `已绑定成功！账号 <span class="mono">${esc(pairing.pairedOpenId)}</span> 已加入白名单，认主窗口已自动关闭。`
    );
  } else if (claimActive) {
    pairingStatusHtml = renderBanner(
      'info',
      `<strong>等待认主中（有效期至 ${esc(formatTime(new Date(pairing.claimExpiresAt).toISOString()))}）</strong><br/>现在直接在手机 QQ 给「${esc(botName)}」发任意一句话即可自动绑定；或发送备用配对码 <span class="mono">/pair ${esc(pairing.code)}</span>。`
    );
  } else if (codeActive) {
    pairingStatusHtml = renderBanner(
      'warn',
      `一键认主窗口已过，仍可在 ${esc(formatTime(new Date(pairing.expiresAt).toISOString()))} 前发送 <span class="mono">/pair ${esc(pairing.code)}</span> 完成绑定。`
    );
  }

  return `
    <div class="stack">
      <div class="card">
        <div class="card-header">
          <h2>${icon('sparkles')} 一键认主白名单</h2>
          <p class="hint">
            开启 <strong>2 分钟一键认主窗口</strong> 后，直接在手机 QQ 给「${esc(botName)}」<strong>随便发一句话</strong>，即可自动将你的账号加入白名单并立即关闭窗口。
          </p>
        </div>

        ${pairingStatusHtml}

        ${
          (claimActive || codeActive) && pairing?.code
            ? `<div class="code-box mono">备用配对指令：/pair ${esc(pairing.code)}</div>`
            : ''
        }

        <div class="actions">
          <button type="button" id="btn-start-pairing" class="btn primary" ${state.busy ? 'disabled' : ''}>
            ${icon('sparkles')}
            <span>${claimActive ? '重新开启 2 分钟认主窗口' : '开启 2 分钟一键认主 / 生成配对码'}</span>
          </button>
          ${
            claimActive || codeActive
              ? `<button type="button" id="btn-cancel-pairing" class="btn danger" ${state.busy ? 'disabled' : ''}>关闭窗口</button>`
              : ''
          }
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h2>${icon('shield')} C2C 私聊白名单（allowedOpenIds）</h2>
          <p class="hint">也可手动粘贴 QQ user_openid 添加或移除白名单成员（保存后立即生效）。</p>
        </div>
        <div class="row-inline">
          <input id="new-openid-input" class="input mono" placeholder="粘贴 QQ user_openid" />
          <button type="button" id="btn-add-openid" class="btn primary" ${state.busy ? 'disabled' : ''}>添加</button>
        </div>
        <div class="chips">
          ${
            allowlist.length === 0
              ? '<span class="hint">当前白名单为空（默认仅响应 /pair 与 /whoami）</span>'
              : allowlist
                  .map(
                    (id) =>
                      `<span class="chip mono"><span>${esc(id)}</span><button type="button" data-remove-openid="${esc(id)}" title="移除">${icon('x')}</button></span>`
                  )
                  .join('')
          }
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h2>${icon('users')} 已绑定的 QQ 对话（${sessions.length}）</h2>
        </div>
        ${
          sessions.length === 0
            ? '<p class="hint">暂无活跃 QQ 私聊会话。</p>'
            : `<div class="session-list">${sessions
                .map(
                  ([openid, info]) => `
              <div class="session-item">
                <div style="min-width:0;flex:1;">
                  <div class="mono"><strong>${esc(openid)}</strong></div>
                  <div class="hint mono">对话：${esc(info.title || info.conversationId || '未建立')} · 项目：${esc(info.projectId || '默认')} · 模型：${esc(info.model || d.config.defaultModel)}</div>
                </div>
                <button type="button" class="btn sm danger" data-clear-session="${esc(openid)}" ${state.busy ? 'disabled' : ''}>重置对话</button>
              </div>`
                )
                .join('')}</div>`
        }
      </div>

      <div class="card">
        <div class="card-header">
          <h2>${icon('terminal')} QQ 内可用指令速查</h2>
        </div>
        <div class="cmd-list">
          <div class="cmd-row"><span class="cmd-key mono">/new [标题]</span><span class="hint">新建对话（默认项目），未填标题按首条内容生成</span></div>
          <div class="cmd-row"><span class="cmd-key mono">/list</span><span class="hint">列出当前工作区的 QQ 会话（行尾附 6 位 id）</span></div>
          <div class="cmd-row"><span class="cmd-key mono">/list all</span><span class="hint">列出全部会话夹，回复编号或名字进入</span></div>
          <div class="cmd-row"><span class="cmd-key mono">/switch &lt;编号&gt;</span><span class="hint">按编号切换（引用列表消息再回编号永不过期）</span></div>
          <div class="cmd-row"><span class="cmd-key mono">/switch &lt;id&gt;</span><span class="hint">按行尾 6 位 id 跨项目切换，例如 /switch e716f0</span></div>
          <div class="cmd-row"><span class="cmd-key mono">/model &lt;名字&gt;</span><span class="hint">查看或切换模型（编号、模糊关键词如 fl/极速 或完整模型 id）</span></div>
          <div class="cmd-row"><span class="cmd-key mono">/current</span><span class="hint">显示当前绑定对话、项目与模型</span></div>
          <div class="cmd-row"><span class="cmd-key mono">/help</span><span class="hint">显示指令帮助</span></div>
        </div>
      </div>
    </div>
  `;
}

function formatPrismSummary(prism) {
  if (!prism?.installed) return '未检测到（使用 Antigravity 原生自适应主题）';
  if (!prism.active) return '已安装但未启用（使用 Antigravity 原生自适应主题）';
  const ver = prism.version ? `v${prism.version} · ` : '';
  const motion = prism.batterySaver ? 'off (省电模式)' : prism.motionLevel || 'standard';
  return `已自动同步 (${ver}${prism.palette} / ${prism.accentTone} / ${prism.cornerStyle} / motion:${motion})`;
}

async function handleCheckUpdate() {
  state.updateCheck = { ...state.updateCheck, loading: true };
  render();
  try {
    const res = await app.callServerTool({
      name: 'qq_app_check_update',
      arguments: {},
    });
    const result = res?.structuredContent || null;
    state.updateCheck = { loading: false, result };
    if (result?.ok) {
      if (result.hasUpdate) {
        setToast('warn', `发现新版本 v${result.latestVersion}（当前 v${result.currentVersion}）`);
      } else {
        setToast('ok', `当前已是最新版本 v${result.currentVersion}`);
      }
    } else {
      setToast('err', `检查更新失败：${result?.error || '未知错误'}`);
    }
  } catch (err) {
    state.updateCheck = {
      loading: false,
      result: { ok: false, error: err.message },
    };
    setToast('err', `检查更新失败：${err.message}`);
  }
}

function renderDiagnosticsTab(d) {
  const allLogs = d.sidecar.recentLogs || [];
  const stats = d.sidecar.stats || { received: 0, sent: 0, failed: 0 };

  const filtered = allLogs.filter((entry) => {
    if (state.logFilter === 'in') return entry.direction === 'in';
    if (state.logFilter === 'out') return entry.direction === 'out';
    if (state.logFilter === 'error') return entry.level === 'error';
    return true;
  });

  return `
    <div class="stack">
      <div class="card">
        <div class="card-header">
          <h2>${icon('activity')} 通道诊断</h2>
          <p class="hint">实时状态与每一次通道收发、热更新和异常日志。</p>
        </div>

        <div class="stat-grid">
          <div class="stat-card stat-recv">
            <span class="hint">通道接收</span>
            <span class="stat-num">${esc(stats.received)}</span>
          </div>
          <div class="stat-card stat-sent">
            <span class="hint">通道发送</span>
            <span class="stat-num ok">${esc(stats.sent)}</span>
          </div>
          <div class="stat-card stat-fail">
            <span class="hint">失败 / 异常</span>
            <span class="stat-num err">${esc(stats.failed)}</span>
          </div>
        </div>

        <div class="kv-list">
          <div class="kv-row">
            <span class="kv-key">配置文件</span>
            <span class="kv-val mono">${esc(d.configPath)}</span>
          </div>
          <div class="kv-row">
            <span class="kv-key">Sidecar 状态</span>
            <span class="kv-val mono">${d.sidecar.running ? `运行中（启动于 ${esc(formatTime(d.sidecar.startedAt))}）` : `未连接（${esc(d.sidecar.error || '离线')}）`}</span>
          </div>
          <div class="kv-row">
            <span class="kv-key">QQ 通道状态</span>
            <span class="kv-val mono">${esc(d.sidecar.transportStatus?.state || 'offline')} — ${esc(d.sidecar.transportStatus?.detail || '未知')}${d.sidecar.transportStatus?.botUsername ? `（${esc(d.sidecar.transportStatus.botUsername)}）` : ''}</span>
          </div>
          <div class="kv-row">
            <span class="kv-key">Antigravity 本地</span>
            <span class="kv-val mono">${d.sidecar.antigravityConnected ? '已连接' : '未检测到（通过 Sidecar 启动后自动注入）'}</span>
          </div>
          <div class="kv-row">
            <span class="kv-key">Obsidian Prism</span>
            <span class="kv-val mono">${esc(formatPrismSummary(d.obsidianPrism))}</span>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="filter-bar">
          <div class="mode-switch">
            <button type="button" class="mode-pill ${state.logFilter === 'all' ? 'active' : ''}" data-log-filter="all">全部 (${allLogs.length})</button>
            <button type="button" class="mode-pill ${state.logFilter === 'in' ? 'active' : ''}" data-log-filter="in">收到</button>
            <button type="button" class="mode-pill ${state.logFilter === 'out' ? 'active' : ''}" data-log-filter="out">发送</button>
            <button type="button" class="mode-pill ${state.logFilter === 'error' ? 'active' : ''}" data-log-filter="error">失败</button>
          </div>
          <button type="button" id="btn-clear-logs" class="btn sm danger" ${state.busy ? 'disabled' : ''}>
            ${icon('trash')}<span>清空日志</span>
          </button>
        </div>

        ${
          filtered.length === 0
            ? '<p class="hint">当前筛选条件下暂无日志记录。</p>'
            : `<div class="log-list">${filtered
                .map((entry) => {
                  const dirLabel =
                    entry.direction === 'in' ? '收' : entry.direction === 'out' ? '发' : '系统';
                  const badgeCls =
                    entry.level === 'error'
                      ? 'err'
                      : entry.level === 'warn'
                        ? 'warn'
                        : entry.direction === 'out'
                          ? 'ok'
                          : '';
                  return `
                <div class="log-row">
                  <span class="log-time mono">${esc(formatTime(entry.time))}</span>
                  <span class="badge ${badgeCls}">${dirLabel}${entry.level === 'error' ? '·失败' : ''}</span>
                  <span class="log-msg">${esc(entry.message)}</span>
                </div>`;
                })
                .join('')}</div>`
        }
      </div>
    </div>
  `;
}

function renderAboutTab(d) {
  const upd = state.updateCheck;
  const res = upd.result;
  const runtime = d.runtime || {};
  const runtimeLabel = [
    runtime.nodeVersion ? `Node.js ${runtime.nodeVersion}` : '',
    runtime.platform ? `${runtime.platform}${runtime.arch ? ` / ${runtime.arch}` : ''}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  let updateStatusHtml = '';
  if (res) {
    if (res.ok) {
      if (res.hasUpdate) {
        updateStatusHtml = `
          ${renderBanner(
            'warn',
            `发现新版本 <strong>v${esc(res.latestVersion)}</strong>（当前 v${esc(res.currentVersion)}）${res.publishedAt ? ` · 发布于 ${esc(formatTime(res.publishedAt))}` : ''}`
          )}
          <div class="code-box mono">${esc(res.updateHint)}</div>
        `;
      } else {
        const extra = res.latestCommit?.sha
          ? `（最新提交 <span class="mono">${esc(res.latestCommit.sha)}</span>：${esc(res.latestCommit.message)}）`
          : res.source === 'release'
            ? '（与 GitHub 最新 Release 一致）'
            : '';
        updateStatusHtml = renderBanner(
          'ok',
          `当前已是最新版本 <strong>v${esc(res.currentVersion)}</strong>${extra}`
        );
      }
    } else {
      updateStatusHtml = renderBanner(
        'err',
        `检查更新失败：${esc(res.error || '网络异常，请稍后重试')}`
      );
    }
  }

  return `
    <div class="stack">
      <div class="card version-hero-card">
        <div class="version-hero">
          <div class="version-hero-main">
            <span class="version-hero-icon"><img src="${pluginLogoUrl}" alt="QQ Bridge Logo" class="version-hero-logo" /></span>
            <div class="card-header">
              <div class="version-hero-title">
                <span>Antigravity QQ Bridge</span>
                <span class="badge mono">v${esc(d.version || '1.0.0')}</span>
                ${
                  res?.ok
                    ? res.hasUpdate
                      ? `<span class="badge warn">可更新至 v${esc(res.latestVersion)}</span>`
                      : '<span class="badge ok">已是最新</span>'
                    : ''
                }
              </div>
              <p class="hint">基于 QQ 官方机器人接口（C2C 私聊）的 Antigravity 原生桥接插件</p>
            </div>
          </div>

          <div class="actions">
            <button type="button" id="btn-check-update" class="btn primary" ${upd.loading || state.busy ? 'disabled' : ''}>
              ${icon('refresh')}<span>${upd.loading ? '正在检查…' : '检查更新'}</span>
            </button>
            ${
              state.canOpenLinks && res?.hasUpdate && res?.releaseUrl
                ? `<button type="button" id="btn-open-release" class="btn">${icon('external-link')}<span>查看新版本</span></button>`
                : ''
            }
            ${
              state.canOpenLinks && d.repoUrl
                ? `<button type="button" id="btn-open-repo" class="btn">${icon('external-link')}<span>GitHub 仓库</span></button>`
                : ''
            }
          </div>
        </div>

        ${updateStatusHtml}

        <div class="kv-list">
          <div class="kv-row">
            <span class="kv-key">插件名称</span>
            <span class="kv-val mono">qq-bridge</span>
          </div>
          <div class="kv-row">
            <span class="kv-key">当前版本</span>
            <span class="kv-val mono">v${esc(d.version || '1.0.0')}</span>
          </div>
          ${
            runtimeLabel
              ? `<div class="kv-row"><span class="kv-key">运行环境</span><span class="kv-val mono">${esc(runtimeLabel)}</span></div>`
              : ''
          }
          <div class="kv-row">
            <span class="kv-key">Obsidian Prism</span>
            <span class="kv-val mono">${esc(formatPrismSummary(d.obsidianPrism))}</span>
          </div>
          <div class="kv-row">
            <span class="kv-key">上次检查更新</span>
            <span class="kv-val mono">${res?.checkedAt ? esc(formatTime(res.checkedAt)) : '尚未检查'}</span>
          </div>
          ${
            d.repoUrl
              ? `<div class="kv-row"><span class="kv-key">项目仓库</span><span class="kv-val mono">${esc(d.repoUrl)}</span></div>`
              : ''
          }
        </div>
      </div>

      ${
        res?.hasUpdate && res?.remoteChangelog
          ? `<div class="card">
              <div class="card-header">
                <h2>${icon('sparkles')} 新版本更新内容（v${esc(res.latestVersion)}）</h2>
                <p class="hint">来自 GitHub 远程仓库的最新变更记录。</p>
              </div>
              <div class="changelog-content">${renderChangelogHtml(res.remoteChangelog)}</div>
            </div>`
          : ''
      }

      <div class="card">
        <div class="card-header">
          <h2>${icon('terminal')} 更新日志 (CHANGELOG)</h2>
          <p class="hint">记录当前已安装版本及历史版本的功能新增与问题修复。</p>
        </div>
        <div class="changelog-content">${renderChangelogHtml(d.changelog || '')}</div>
      </div>
    </div>
  `;
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  if (!state.dashboard) {
    root.innerHTML = `<div class="shell"><div class="card"><p class="hint">正在连接 QQ Bridge 服务…</p></div></div>`;
    return;
  }

  const d = state.dashboard;
  const ts = d.sidecar.transportStatus || { state: 'offline', detail: '' };
  let statusBadge = '<span class="badge warn"><span class="dot"></span>未启动</span>';
  if (!d.sidecar.running) {
    statusBadge = '<span class="badge warn"><span class="dot"></span>Sidecar 未启动</span>';
  } else if (ts.state === 'online') {
    statusBadge = `<span class="badge ok"><span class="dot dot-pulse"></span>QQ 已在线${ts.botUsername ? ` · ${esc(ts.botUsername)}` : ''}</span>`;
  } else if (ts.state === 'connecting') {
    statusBadge = '<span class="badge warn"><span class="dot dot-pulse"></span>QQ 连接中…</span>';
  } else if (ts.state === 'listening') {
    statusBadge = '<span class="badge ok"><span class="dot dot-pulse"></span>Webhook 监听中</span>';
  } else if (ts.state === 'error') {
    statusBadge = '<span class="badge err"><span class="dot"></span>QQ 连接异常</span>';
  } else {
    statusBadge = '<span class="badge warn"><span class="dot"></span>QQ 离线</span>';
  }

  const warnings =
    d.validationErrors && d.validationErrors.length > 0
      ? renderBanner('warn', `待完成配置：${esc(d.validationErrors.join('；'))}`)
      : ts.state === 'error'
        ? renderBanner('err', esc(ts.detail))
        : '';

  const toastHtml = state.toast
    ? renderBanner(state.toast.kind, esc(state.toast.text), { dismissId: 'btn-dismiss-toast' })
    : '';

  const isTabSwitch = lastRenderedTab !== null && lastRenderedTab !== state.tab;
  lastRenderedTab = state.tab;

  let bodyHtml = '';
  if (state.tab === 'config') bodyHtml = renderConfigTab(d);
  else if (state.tab === 'behavior') bodyHtml = renderBehaviorTab(d);
  else if (state.tab === 'sessions') bodyHtml = renderSessionsTab(d);
  else if (state.tab === 'diagnostics') bodyHtml = renderDiagnosticsTab(d);
  else bodyHtml = renderAboutTab(d);

  root.innerHTML = `
    <div class="shell">
      <div class="header">
        <div class="title-wrap">
          <span class="title-icon">${icon('message')}</span>
          <h1 class="title">QQ Bridge</h1>
          ${statusBadge}
          <button type="button" id="btn-header-version" class="badge subtle mono badge-btn" title="查看版本与更新">v${esc(d.version || '1.0.0')}</button>
          <span class="badge subtle mono">${esc(d.config.mode)}</span>
          ${d.obsidianPrism?.active ? '<span class="badge subtle">Prism</span>' : ''}
          ${
            state.updateCheck.result?.hasUpdate
              ? `<button type="button" id="btn-header-update" class="badge warn badge-btn">有新版本 v${esc(state.updateCheck.result.latestVersion)}</button>`
              : ''
          }
        </div>
        <button type="button" id="btn-refresh" class="btn sm" ${state.busy ? 'disabled' : ''}>
          ${icon('refresh')}<span>刷新状态</span>
        </button>
      </div>

      ${warnings}
      ${toastHtml}

      <div class="tabs">
        <button type="button" class="tab ${state.tab === 'config' ? 'active' : ''}" data-tab="config">
          ${icon('qr')}<span>连接</span>
        </button>
        <button type="button" class="tab ${state.tab === 'behavior' ? 'active' : ''}" data-tab="behavior">
          ${icon('sliders')}<span>行为设置</span>
        </button>
        <button type="button" class="tab ${state.tab === 'sessions' ? 'active' : ''}" data-tab="sessions">
          ${icon('users')}<span>白名单与会话</span>
        </button>
        <button type="button" class="tab ${state.tab === 'diagnostics' ? 'active' : ''}" data-tab="diagnostics">
          ${icon('activity')}<span>诊断</span>
        </button>
        <button type="button" class="tab ${state.tab === 'about' ? 'active' : ''}" data-tab="about">
          ${icon('tag')}<span>版本与更新</span>
        </button>
      </div>

      <div class="${isTabSwitch ? 'tab-panel-enter' : ''}">${bodyHtml}</div>
    </div>
  `;

  bindEvents();
}

function bindEvents() {
  document.getElementById('btn-refresh')?.addEventListener('click', refreshDashboard);
  document.getElementById('btn-dismiss-toast')?.addEventListener('click', () => {
    state.toast = null;
    render();
  });

  for (const btn of document.querySelectorAll('[data-tab]')) {
    btn.addEventListener('click', () => {
      state.tab = btn.getAttribute('data-tab');
      render();
    });
  }

  for (const btn of document.querySelectorAll('[data-connect-mode]')) {
    btn.addEventListener('click', () => {
      state.connectMode = btn.getAttribute('data-connect-mode');
      render();
    });
  }

  for (const btn of document.querySelectorAll('[data-log-filter]')) {
    btn.addEventListener('click', () => {
      state.logFilter = btn.getAttribute('data-log-filter');
      render();
    });
  }

  document.getElementById('btn-start-qr-bind')?.addEventListener('click', handleStartQrBind);
  document.getElementById('btn-cancel-qr-bind')?.addEventListener('click', () => {
    stopQrPolling();
    state.qrBind = {
      status: 'idle',
      taskId: null,
      connectUrl: null,
      appId: null,
      error: null,
    };
    render();
  });
  document.getElementById('btn-open-qr-url')?.addEventListener('click', () => {
    if (state.qrBind.connectUrl) {
      app.openLink({ url: state.qrBind.connectUrl }).catch(() => {});
    }
  });
  document.getElementById('btn-start-pairing')?.addEventListener('click', handleStartPairing);
  document.getElementById('btn-cancel-pairing')?.addEventListener('click', handleCancelPairing);
  document.getElementById('btn-open-qq-portal')?.addEventListener('click', () => {
    app.openLink({ url: 'https://q.qq.com/qqbot/openclaw/index.html' }).catch(() => {});
  });

  document.getElementById('config-form')?.addEventListener('submit', handleSaveConfig);
  document.getElementById('behavior-form')?.addEventListener('submit', handleSaveBehavior);
  document.getElementById('btn-reset-channel-prompt')?.addEventListener('click', () => {
    const el = document.getElementById('channelContextPrompt');
    if (el && state.dashboard?.defaultChannelContextPrompt) {
      el.value = state.dashboard.defaultChannelContextPrompt;
    }
  });
  document.getElementById('btn-pick-folder-native')?.addEventListener('click', handlePickFolderNative);
  document.getElementById('btn-toggle-folder-browser')?.addEventListener('click', () => {
    if (state.folderBrowser.open) {
      state.folderBrowser.open = false;
      render();
    } else {
      const startDir =
        document.getElementById('sessionFolderPath')?.value?.trim() ||
        state.dashboard?.config?.sessionFolderPath ||
        '';
      loadFolderBrowser(startDir);
    }
  });
  document.getElementById('btn-reset-session-folder')?.addEventListener('click', () => {
    if (state.dashboard?.defaultSessionFolderPath) {
      applyPickedSessionFolder(state.dashboard.defaultSessionFolderPath);
    }
  });
  for (const btn of document.querySelectorAll('[data-quick-folder]')) {
    btn.addEventListener('click', () => {
      applyPickedSessionFolder(btn.getAttribute('data-quick-folder'));
    });
  }
  document.getElementById('btn-dir-up')?.addEventListener('click', () => {
    loadFolderBrowser(state.folderBrowser.parentPath || '');
  });
  document.getElementById('btn-dir-select-current')?.addEventListener('click', () => {
    if (state.folderBrowser.currentPath) {
      applyPickedSessionFolder(state.folderBrowser.currentPath);
    }
  });
  for (const btn of document.querySelectorAll('[data-browse-dir]')) {
    btn.addEventListener('click', () => {
      loadFolderBrowser(btn.getAttribute('data-browse-dir'));
    });
  }
  document.getElementById('btn-test-sign')?.addEventListener('click', handleTestSign);
  document.getElementById('mode')?.addEventListener('change', (e) => {
    const fields = document.getElementById('webhook-fields');
    if (fields) {
      fields.classList.toggle('hidden', e.target.value !== 'webhook');
    }
  });

  document.getElementById('btn-add-openid')?.addEventListener('click', handleAddOpenId);
  for (const btn of document.querySelectorAll('[data-remove-openid]')) {
    btn.addEventListener('click', () => {
      handleRemoveOpenId(btn.getAttribute('data-remove-openid'));
    });
  }
  for (const btn of document.querySelectorAll('[data-clear-session]')) {
    btn.addEventListener('click', () => {
      handleClearSession(btn.getAttribute('data-clear-session'));
    });
  }
  document.getElementById('btn-clear-logs')?.addEventListener('click', handleClearLogs);
  document.getElementById('btn-check-update')?.addEventListener('click', handleCheckUpdate);
  document.getElementById('btn-open-repo')?.addEventListener('click', () => {
    if (state.dashboard?.repoUrl) {
      app.openLink({ url: state.dashboard.repoUrl }).catch(() => {});
    }
  });
  document.getElementById('btn-open-release')?.addEventListener('click', () => {
    const url = state.updateCheck.result?.releaseUrl || state.dashboard?.repoUrl;
    if (url) {
      app.openLink({ url }).catch(() => {});
    }
  });
  document.getElementById('btn-header-version')?.addEventListener('click', () => {
    state.tab = 'about';
    render();
  });
  document.getElementById('btn-header-update')?.addEventListener('click', () => {
    state.tab = 'about';
    render();
  });
}

// Register handlers BEFORE connecting so no notification is missed
app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    updateDashboardState(result.structuredContent);
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme === 'dark' || ctx?.theme === 'light') {
    state.hostTheme = ctx.theme;
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  applyObsidianPrismTheme(state.dashboard?.obsidianPrism);
};

async function init() {
  applyObsidianPrismTheme(null);
  render();
  await app.connect();
  const caps = app.getHostCapabilities();
  state.canOpenLinks = Boolean(caps?.openLinks);

  const ctx = app.getHostContext();
  if (ctx?.theme === 'dark' || ctx?.theme === 'light') {
    state.hostTheme = ctx.theme;
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  applyObsidianPrismTheme(state.dashboard?.obsidianPrism);

  if (typeof window !== 'undefined') {
    window.addEventListener('focus', syncThemeOnFocus);
  }

  if (!state.dashboard) {
    await refreshDashboard();
  }
}

init().catch((err) => {
  setToast('err', `MCP App 初始化失败：${err.message}`);
});
