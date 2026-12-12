import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import qrcode from 'qrcode-generator';

const app = new App({ name: 'QQ Bridge Console', version: '1.0.0' }, {});

let state = {
  tab: 'config', // 'config' | 'behavior' | 'sessions' | 'diagnostics'
  connectMode: 'qr', // 'qr' | 'manual'
  logFilter: 'all', // 'all' | 'in' | 'out' | 'error'
  dashboard: null,
  busy: false,
  toast: null, // { kind: 'ok' | 'err' | 'warn', text: string }
  signResult: null,
  canOpenLinks: false,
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
        state.dashboard = res.structuredContent;
        if (nextP?.pairedOpenId) {
          stopPairPolling();
          setToast(
            'ok',
            `✅ 白名单绑定成功！已自动将 ${nextP.pairedOpenId} 加入白名单并关闭认主窗口。`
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
    return qr.createSvgTag({ scalable: true, margin: 2 });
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
      state.dashboard = res.structuredContent;
      render();
    }
  } catch (err) {
    setToast('err', `刷新失败：${err.message}`);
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
          state.dashboard = data.dashboard;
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
      state.dashboard = res.structuredContent;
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
      state.dashboard = res.structuredContent;
    }
    setToast('ok', '已关闭认主/配对绑定窗口');
  } catch (err) {
    setToast('err', `关闭绑定窗口失败：${err.message}`);
  }
}

async function handleSavePairBotUin() {
  const input = document.getElementById('pair-bot-uin');
  const botUin = String(input?.value || '').trim();
  try {
    const res = await callAppTool('qq_app_save_config', { botUin });
    if (res?.structuredContent) {
      state.dashboard = res.structuredContent;
    }
    setToast('ok', botUin ? `已更新机器人 QQ 号（${botUin}），扫码可直接打开机器人私聊` : '已清空机器人 QQ 号');
  } catch (err) {
    setToast('err', `保存失败：${err.message}`);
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
    botUin: String(fd.get('botUin') || '').trim(),
    mode: String(fd.get('mode') || 'webhook'),
    sandbox: fd.get('sandbox') === 'on',
    webhookHost: String(fd.get('webhookHost') || '127.0.0.1').trim(),
    webhookPort: Number(fd.get('webhookPort') || 18765),
    webhookPath: String(fd.get('webhookPath') || '/qq/webhook').trim(),
    allowedOpenIds: current.allowedOpenIds || [],
    allowAllWhenEmpty: fd.get('allowAllWhenEmpty') === 'on',
    defaultModel: String(fd.get('defaultModel') || 'flash').trim(),
    defaultReasoningLevel: String(fd.get('defaultReasoningLevel') || 'medium').trim(),
    projectId: String(fd.get('projectId') || '').trim(),
    autoFallbackReply: fd.get('autoFallbackReply') === 'on',
  };

  try {
    const res = await callAppTool('qq_app_save_config', payload);
    if (res?.structuredContent) {
      state.dashboard = res.structuredContent;
    }
    setToast(
      'ok',
      `连接配置已保存到 ${state.dashboard?.configPath || 'config.json'}（修改 AppID/Secret/接入模式后请重启 Sidecar 生效）`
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
    permissionPreset: String(fd.get('permissionPreset') || 'turbo'),
    allowOtherSessionsPush: fd.get('allowOtherSessionsPush') === 'on',
    attachmentMergeWindowMs: Math.max(0, Number(fd.get('attachmentMergeWindowMs') ?? 10000)),
    autoProcessAttachmentsOnTimeout: fd.get('autoProcessAttachmentsOnTimeout') === 'on',
    maxReplyChars: Math.max(0, Number(fd.get('maxReplyChars') ?? 1500)),
    replyAggregateSilenceMs: Math.max(0, Number(fd.get('replyAggregateSilenceMs') ?? 1500)),
    channelContextPrompt: String(fd.get('channelContextPrompt') || '').trim(),
    sessionFolderPath: String(fd.get('sessionFolderPath') || '').trim(),
  };

  try {
    const res = await callAppTool('qq_app_save_config', payload);
    if (res?.structuredContent) {
      state.dashboard = res.structuredContent;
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
      state.dashboard = res.structuredContent;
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
      state.dashboard = res.structuredContent;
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
      state.dashboard = res.structuredContent;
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
      state.dashboard = res.structuredContent;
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

  let leftBox = '<span class="hint">点击右侧按钮<br/>生成 QQ 开放平台<br/>授权二维码</span>';
  if (qr.status === 'loading') {
    leftBox = '<span class="hint">正在向 QQ 开放平台<br/>请求授权二维码…</span>';
  } else if (qr.connectUrl && (qr.status === 'pending' || qr.status === 'expired')) {
    leftBox = makeQrSvg(qr.connectUrl);
  } else if (qr.status === 'completed' || hasCredentials) {
    leftBox =
      '<div style="text-align:center;color:var(--color-text-success,#137333);font-weight:600;">✅<br/>已授权连接</div>';
  }

  let statusHtml = '';
  if (qr.status === 'pending') {
    statusHtml = `
      <div class="banner">
        <strong>等待手机 QQ 扫码授权…</strong><br/>
        请用手机 QQ 扫描左侧二维码，将直接跳转至 <strong>QQ 开放平台</strong>，在手机上选择或创建机器人并确认授权。授权完成后本机将自动加密接收 AppID 与 AppSecret。
      </div>
    `;
  } else if (qr.status === 'expired') {
    statusHtml = `<div class="banner err">二维码已过期，请点击下方「重新生成授权二维码」。</div>`;
  } else if (qr.status === 'completed') {
    statusHtml = `<div class="banner ok">✅ 已通过 QQ 开放平台扫码授权连接成功！<br/>当前机器人 AppID：<span class="mono">${esc(qr.appId || cfg.appId)}</span>（AppSecret 已 AES-256-GCM 端到端加密写入本地配置）</div>`;
  } else if (qr.status === 'error') {
    statusHtml = `<div class="banner err">请求 QQ 开放平台失败：${esc(qr.error)}<br/>你也可以切换到「手动填 AppID 连接」手动填写凭证。</div>`;
  } else if (hasCredentials) {
    statusHtml = `<div class="banner ok">当前已绑定机器人 AppID：<span class="mono">${esc(cfg.appId)}</span>（AppSecret 已保存）。如需更换机器人，可点击下方重新扫码授权。</div>`;
  } else {
    statusHtml = `<p class="hint">手机 QQ 扫码后会直接跳转至 <strong>QQ 开放平台</strong> 手机端授权页，确认后自动加密回传 AppID 与 AppSecret 到本机，全程无需手动复制密钥。</p>`;
  }

  return `
    <div class="card">
      <h2>QQ 开放平台扫码授权连接</h2>
      <p class="hint">使用 QQ 开放平台官方端到端加密绑定流程（AES-256-GCM），密钥仅在本地解密保存，不会经过大模型。</p>

      <div class="qr-layout">
        <div class="qr-box">${leftBox}</div>
        <div style="display:flex;flex-direction:column;gap:10px;">
          ${statusHtml}
          <div class="actions">
            <button type="button" id="btn-start-qr-bind" class="btn primary" ${qr.status === 'loading' ? 'disabled' : ''}>
              ${qr.status === 'pending' ? '刷新授权二维码' : hasCredentials ? '重新扫码更换机器人' : '生成 QQ 开放平台授权二维码'}
            </button>
            ${
              qr.status === 'pending'
                ? '<button type="button" id="btn-cancel-qr-bind" class="btn">取消等待</button>'
                : ''
            }
            ${
              state.canOpenLinks && qr.connectUrl
                ? '<button type="button" id="btn-open-qr-url" class="btn">在浏览器打开授权页</button>'
                : state.canOpenLinks
                  ? '<button type="button" id="btn-open-qq-portal" class="btn">打开 QQ 开放平台</button>'
                  : ''
            }
          </div>
          <p class="hint">
            提示：如需调整接入模式（Webhook / WebSocket）或手动填写已有 AppID/AppSecret，可随时切换到上方「手动填 AppID 连接」。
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
      <h2>手动填 AppID 连接（QQ 官方机器人）</h2>
      <p class="hint">此表单通过本地应用私有工具直写配置文件，AppSecret 不会发送给大模型。</p>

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
        <div class="field">
          <label for="botUin">机器人 QQ 号（可选，用于扫码直连）</label>
          <input id="botUin" name="botUin" class="input mono" value="${esc(cfg.botUin || '')}" placeholder="可选" />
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
          <label for="defaultModel">默认模型</label>
          <select id="defaultModel" name="defaultModel" class="select">
            <option value="flash" ${cfg.defaultModel === 'flash' ? 'selected' : ''}>flash（快速均衡）</option>
            <option value="pro" ${cfg.defaultModel === 'pro' ? 'selected' : ''}>pro（深度推理）</option>
            <option value="flash_lite" ${cfg.defaultModel === 'flash_lite' ? 'selected' : ''}>flash_lite（极速轻量）</option>
          </select>
        </div>
        <div class="field">
          <label for="defaultReasoningLevel">默认推理等级</label>
          <select id="defaultReasoningLevel" name="defaultReasoningLevel" class="select">
            <option value="low" ${cfg.defaultReasoningLevel === 'low' ? 'selected' : ''}>低 (low)</option>
            <option value="medium" ${cfg.defaultReasoningLevel === 'medium' ? 'selected' : ''}>中 (medium)</option>
            <option value="high" ${cfg.defaultReasoningLevel === 'high' ? 'selected' : ''}>高 (high)</option>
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
          <input id="webhookPort" name="webhookPort" type="number" class="input mono" value="${esc(cfg.webhookPort)}" />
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

      <div class="grid">
        <div class="field">
          <label for="projectId">默认固定项目 ID（可选，QQ 新建对话默认落在此项目）</label>
          <input id="projectId" name="projectId" class="input mono" value="${esc(cfg.projectId)}" placeholder="留空使用默认工作区或行为设置中的会话文件夹路径" />
        </div>
      </div>

      <label class="checkbox-row">
        <input type="checkbox" name="autoFallbackReply" ${cfg.autoFallbackReply ? 'checked' : ''} />
        开启自动兜底回复（Agent 未显式调用 MCP 回复时，自动从对话记录转发结果到 QQ）
      </label>

      <label class="checkbox-row">
        <input type="checkbox" name="sandbox" ${cfg.sandbox ? 'checked' : ''} />
        使用 QQ 开放平台沙箱环境（sandbox.api.sgroup.qq.com）
      </label>

      <label class="checkbox-row">
        <input type="checkbox" name="allowAllWhenEmpty" ${cfg.allowAllWhenEmpty ? 'checked' : ''} />
        白名单为空时允许任意私聊（不推荐，建议扫码配对或通过 /whoami 加入白名单）
      </label>

      <div class="actions">
        <button type="submit" class="btn primary" ${state.busy ? 'disabled' : ''}>保存连接配置</button>
        <button type="button" id="btn-test-sign" class="btn" ${state.busy ? 'disabled' : ''}>测试 Ed25519 回调签名</button>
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
    <div class="mode-switch">
      <button type="button" class="mode-pill ${state.connectMode === 'qr' ? 'active' : ''}" data-connect-mode="qr">扫码连接</button>
      <button type="button" class="mode-pill ${state.connectMode === 'manual' ? 'active' : ''}" data-connect-mode="manual">手动填 AppID 连接</button>
    </div>
    ${state.connectMode === 'qr' ? renderQrConnectCard(d) : renderManualConfigCard(d)}
  `;
}

function renderBehaviorTab(d) {
  const cfg = d.config;
  const presets = d.permissionPresets || [];
  const activePreset = presets.find((p) => p.id === cfg.permissionPreset);

  return `
    <form id="behavior-form" style="display:flex;flex-direction:column;gap:14px;">
      <div class="card">
        <h2>权限</h2>
        <p class="hint">本频道之后新建的会话用哪套权限。</p>

        <div class="setting-item">
          <div class="setting-title">QQ 对话的权限预设</div>
          <p class="hint">
            只影响之后新建或采纳的会话；会话第一个回合开始后就锁定预设。默认「极速」，Antigravity 执行命令时不再问你——问的话消息会发到 QQ，而任务会一直等着你回答。想验证权限提示能不能回流到手机，把这里切成能弹提示的那个预设。
          </p>
          <select id="permissionPreset" name="permissionPreset" class="select">
            ${presets
              .map(
                (p) =>
                  `<option value="${esc(p.id)}" ${p.id === cfg.permissionPreset ? 'selected' : ''}>${esc(p.name)} — ${esc(p.description)}</option>`
              )
              .join('')}
          </select>
          ${activePreset ? `<div class="hint">当前选择：<strong>${esc(activePreset.name)}</strong>（${esc(activePreset.description)}）</div>` : ''}
        </div>
      </div>

      <div class="card">
        <h2>行为设置</h2>
        <p class="hint">通道收到消息后怎么处理。改完点「保存设置」。这里所有设置都立即生效，不用重启。</p>

        <div class="setting-item">
          <label class="checkbox-row">
            <input type="checkbox" name="allowOtherSessionsPush" ${cfg.allowOtherSessionsPush ? 'checked' : ''} />
            <span class="setting-title">允许其他会话推送到 QQ</span>
          </label>
          <p class="hint">开启后，任何会话都能主动发消息或文件到 QQ——包括你正在电脑上干活、它做完后通知你的情况。关掉则只有 QQ 对话自己那个会话能发。（默认开启）</p>
        </div>

        <div class="grid">
          <div class="setting-item">
            <label for="attachmentMergeWindowMs" class="setting-title">附件合并窗口（毫秒）</label>
            <input id="attachmentMergeWindowMs" name="attachmentMergeWindowMs" type="number" min="0" step="1" class="input mono" value="${esc(cfg.attachmentMergeWindowMs)}" />
            <p class="hint">用户先发图再打字时，等这么久把它们合成一次提交。填 0 表示不等待。（默认 10000）</p>
          </div>

          <div class="setting-item">
            <label for="replyAggregateSilenceMs" class="setting-title">回复聚合静默窗口（毫秒）</label>
            <input id="replyAggregateSilenceMs" name="replyAggregateSilenceMs" type="number" min="0" step="1" class="input mono" value="${esc(cfg.replyAggregateSilenceMs)}" />
            <p class="hint">间隔小于这个值就合并成一条。调大更完整但更慢，调小更快但可能拆成多条。</p>
          </div>
        </div>

        <div class="setting-item">
          <label class="checkbox-row">
            <input type="checkbox" name="autoProcessAttachmentsOnTimeout" ${cfg.autoProcessAttachmentsOnTimeout ? 'checked' : ''} />
            <span class="setting-title">等不到文字就自动处理附件</span>
          </label>
          <p class="hint">关掉不是忽略附件，而是等用户说了话再一起回答。</p>
        </div>

        <div class="setting-item">
          <label for="maxReplyChars" class="setting-title">单条回复字数上限</label>
          <input id="maxReplyChars" name="maxReplyChars" type="number" min="0" step="1" class="input mono" value="${esc(cfg.maxReplyChars)}" />
          <p class="hint">超过就作为 .md 文件发送，不截断。填 0 表示不限制。</p>
        </div>

        <div class="setting-item">
          <div class="setting-row">
            <label for="channelContextPrompt" class="setting-title">渠道上下文说明</label>
            <button type="button" id="btn-reset-channel-prompt" class="btn">恢复默认</button>
          </div>
          <textarea id="channelContextPrompt" name="channelContextPrompt" class="textarea">${esc(cfg.channelContextPrompt)}</textarea>
          <p class="hint">这段话会随每条消息交给 agent，告诉它你在手机上，看不到这台电脑的屏幕和文件系统。</p>
        </div>

        <div class="setting-item">
          <div class="setting-row">
            <label for="sessionFolderPath" class="setting-title">会话文件夹路径</label>
            <div class="actions">
              <button type="button" id="btn-pick-folder-native" class="btn primary" ${state.busy ? 'disabled' : ''}>📂 选择文件夹…</button>
              <button type="button" id="btn-toggle-folder-browser" class="btn" ${state.busy ? 'disabled' : ''}>${state.folderBrowser.open ? '收起目录浏览' : '🗂️ 面板内浏览'}</button>
              <button type="button" id="btn-reset-session-folder" class="btn">恢复默认</button>
            </div>
          </div>
          <input id="sessionFolderPath" name="sessionFolderPath" class="input mono" value="${esc(cfg.sessionFolderPath)}" placeholder="默认：${esc(d.defaultSessionFolderPath || '')}" />
          ${
            Array.isArray(d.quickFolders) && d.quickFolders.length > 0
              ? `<div class="chips">${d.quickFolders
                  .map(
                    (f) =>
                      `<button type="button" class="quick-folder-chip mono" data-quick-folder="${esc(f.path)}" title="${esc(f.path)}">📁 ${esc(f.label)}</button>`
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
                          ? `<button type="button" id="btn-dir-up" class="btn">⬆ 上级</button>`
                          : ''
                      }
                      ${
                        state.folderBrowser.currentPath
                          ? `<button type="button" id="btn-dir-select-current" class="btn primary">✓ 选定此文件夹</button>`
                          : ''
                      }
                    </div>
                  </div>
                  ${
                    state.folderBrowser.loading
                      ? '<div class="hint">正在读取子目录…</div>'
                      : state.folderBrowser.error
                        ? `<div class="banner err">${esc(state.folderBrowser.error)}</div>`
                        : state.folderBrowser.entries.length === 0
                          ? '<div class="hint">当前目录下没有子文件夹，可直接点击右上角「选定此文件夹」。</div>'
                          : `<div class="dir-list">${state.folderBrowser.entries
                              .map(
                                (item) =>
                                  `<button type="button" class="dir-entry mono" data-browse-dir="${esc(item.path)}" title="${esc(item.path)}">📁 ${esc(item.name)}</button>`
                              )
                              .join('')}</div>`
                  }
                </div>`
              : ''
          }
          <p class="hint">支持弹窗选择、面板内点击浏览或一键点选常用目录（新建 QQ 对话将默认落在此目录）。</p>
        </div>

        <div class="actions">
          <button type="submit" class="btn primary" ${state.busy ? 'disabled' : ''}>保存设置</button>
        </div>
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

  const botUin = d.config.botUin || '';
  const qrPayload = botUin
    ? `https://qun.qq.com/qunpro/robot/qunshare?robot_uin=${encodeURIComponent(botUin)}`
    : codeActive
      ? `/pair ${pairing.code}`
      : '';

  return `
    <div class="card">
      <h2>一键认主 & 扫码配对白名单</h2>
      <p class="hint">
        点击下方按钮开启 <strong>2 分钟一键认主窗口</strong>，直接在手机 QQ 给「${esc(botName)}」<strong>随便发一句话</strong>（如“你好”），即可自动将你的账号加入白名单并立即关闭窗口，无需手输 OpenID。
      </p>

      <div class="qr-layout">
        <div class="qr-box">
          ${
            qrPayload
              ? makeQrSvg(qrPayload)
              : '<span class="hint">点击右侧开启<br/>一键认主 /<br/>生成配对二维码</span>'
          }
        </div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${
            pairedDone
              ? `<div class="banner ok">✅ 已绑定成功！<br/>账号 <span class="mono">${esc(pairing.pairedOpenId)}</span> 已加入白名单，认主窗口已自动关闭。</div>`
              : claimActive
                ? `<div class="banner">
                    <strong>⏳ 等待认主中（有效期至 ${esc(formatTime(new Date(pairing.claimExpiresAt).toISOString()))}）</strong><br/>
                    现在在手机 QQ 给「${esc(botName)}」发任意一句话即可自动绑定；或发送 <span class="mono">/pair ${esc(pairing.code)}</span>。
                  </div>`
                : codeActive
                  ? `<div class="banner">
                      一键认主窗口已过，仍可在 ${esc(formatTime(new Date(pairing.expiresAt).toISOString()))} 前发送 <span class="mono">/pair ${esc(pairing.code)}</span> 完成绑定。
                    </div>`
                  : '<p class="hint">未开启绑定窗口时，陌生人的私聊会被自动拦截。</p>'
          }

          <div class="actions">
            <button type="button" id="btn-start-pairing" class="btn primary" ${state.busy ? 'disabled' : ''}>
              ${claimActive ? '重新开启 2 分钟认主窗口' : '✨ 开启 2 分钟一键认主 / 生成配对码'}
            </button>
            ${
              claimActive || codeActive
                ? `<button type="button" id="btn-cancel-pairing" class="btn danger" ${state.busy ? 'disabled' : ''}>关闭窗口</button>`
                : ''
            }
          </div>

          <div class="row-inline">
            <input id="pair-bot-uin" class="input mono" value="${esc(botUin)}" placeholder="可选：填机器人 QQ 号，左侧二维码将扫码直达机器人私聊" />
            <button type="button" id="btn-save-pair-bot-uin" class="btn" ${state.busy ? 'disabled' : ''}>更新二维码</button>
          </div>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>C2C 私聊白名单（allowedOpenIds）</h2>
      <p class="hint">也可手动粘贴 QQ user_openid 添加或移除白名单成员（保存后立即生效）。</p>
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
                    `<span class="chip mono">${esc(id)}<button type="button" data-remove-openid="${esc(id)}" title="移除">×</button></span>`
                )
                .join('')
        }
      </div>
    </div>

    <div class="card">
      <h2>已绑定的 QQ 对话（${sessions.length}）</h2>
      ${
        sessions.length === 0
          ? '<p class="hint">暂无活跃 QQ 私聊会话。</p>'
          : sessions
              .map(
                ([openid, info]) => `
            <div class="session-item">
              <div>
                <div class="mono"><strong>${esc(openid)}</strong></div>
                <div class="hint mono">对话：${esc(info.title || info.conversationId || '未建立')} · 项目：${esc(info.projectId || '默认')} · 权限：${esc(info.lockedPermissionPreset || d.config.permissionPreset)} · 模型：${esc(info.model || d.config.defaultModel)}/${esc(info.reasoningLevel || d.config.defaultReasoningLevel)}</div>
              </div>
              <button type="button" class="btn danger" data-clear-session="${esc(openid)}" ${state.busy ? 'disabled' : ''}>重置对话</button>
            </div>`
              )
              .join('')
      }
    </div>

    <div class="card">
      <h2>QQ 内可用指令速查</h2>
      <div class="code-box mono">/new [标题]      新建对话（默认项目）
/list            列出本工作区会话
/list all        列出全部会话夹，回复编号或名字进入
/switch &lt;编号&gt;   切换（引用列表消息再回编号永不过期）
/switch &lt;id&gt;     按 6 位 id 切换，如 /switch e716f0
/model &lt;名字&gt;    查看或切换模型（名字、编号或 id）
/model 等级 &lt;等级&gt; 切换推理等级（低/中/高）
/current         显示当前对话
/cancel          中断当前任务
/help            显示帮助</div>
    </div>
  `;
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
    <div class="card">
      <h2>诊断</h2>
      <p class="hint">日志记录了通道的每一次收发与失败。</p>

      <div class="stat-grid">
        <div class="stat-card">
          <span class="hint">通道接收</span>
          <span class="stat-num">${esc(stats.received)}</span>
        </div>
        <div class="stat-card">
          <span class="hint">通道发送</span>
          <span class="stat-num ok">${esc(stats.sent)}</span>
        </div>
        <div class="stat-card">
          <span class="hint">失败 / 异常</span>
          <span class="stat-num err">${esc(stats.failed)}</span>
        </div>
      </div>

      <div class="code-box mono">
        配置文件：${esc(d.configPath)}<br/>
        Sidecar 状态：${d.sidecar.running ? `运行中（启动于 ${esc(formatTime(d.sidecar.startedAt))}）` : `未连接（${esc(d.sidecar.error || '离线')}）`}<br/>
        QQ 通道状态：${esc(d.sidecar.transportStatus?.state || 'offline')} — ${esc(d.sidecar.transportStatus?.detail || '未知')}${d.sidecar.transportStatus?.botUsername ? `（机器人：${esc(d.sidecar.transportStatus.botUsername)}）` : ''}<br/>
        Antigravity 本地服务：${d.sidecar.antigravityConnected ? '已连接' : '未检测到（通过 Antigravity Sidecar 启动后自动注入）'}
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
        <button type="button" id="btn-clear-logs" class="btn danger" ${state.busy ? 'disabled' : ''}>清空日志</button>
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
                <span>${esc(entry.message)}</span>
              </div>`;
              })
              .join('')}</div>`
      }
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
    statusBadge = `<span class="badge ok"><span class="dot"></span>QQ 已在线${ts.botUsername ? ` · ${esc(ts.botUsername)}` : ''}</span>`;
  } else if (ts.state === 'connecting') {
    statusBadge = '<span class="badge warn"><span class="dot"></span>QQ 连接中…</span>';
  } else if (ts.state === 'listening') {
    statusBadge = '<span class="badge ok"><span class="dot"></span>Webhook 监听中</span>';
  } else if (ts.state === 'error') {
    statusBadge = '<span class="badge err"><span class="dot"></span>QQ 连接异常</span>';
  } else {
    statusBadge = '<span class="badge warn"><span class="dot"></span>QQ 离线</span>';
  }

  const warnings =
    d.validationErrors && d.validationErrors.length > 0
      ? `<div class="banner">待完成配置：${esc(d.validationErrors.join('；'))}</div>`
      : ts.state === 'error'
        ? `<div class="banner err">${esc(ts.detail)}</div>`
        : '';

  const toastHtml = state.toast
    ? `<div class="banner ${esc(state.toast.kind)}">${esc(state.toast.text)}</div>`
    : '';

  let bodyHtml = '';
  if (state.tab === 'config') bodyHtml = renderConfigTab(d);
  else if (state.tab === 'behavior') bodyHtml = renderBehaviorTab(d);
  else if (state.tab === 'sessions') bodyHtml = renderSessionsTab(d);
  else bodyHtml = renderDiagnosticsTab(d);

  root.innerHTML = `
    <div class="shell">
      <div class="header">
        <div class="title-wrap">
          <h1 class="title">QQ Bridge 控制台</h1>
          ${statusBadge}
          <span class="badge mono">${esc(d.config.mode)}</span>
        </div>
        <button type="button" id="btn-refresh" class="btn" ${state.busy ? 'disabled' : ''}>刷新状态</button>
      </div>

      ${warnings}
      ${toastHtml}

      <div class="tabs">
        <button type="button" class="tab ${state.tab === 'config' ? 'active' : ''}" data-tab="config">连接</button>
        <button type="button" class="tab ${state.tab === 'behavior' ? 'active' : ''}" data-tab="behavior">权限与行为</button>
        <button type="button" class="tab ${state.tab === 'sessions' ? 'active' : ''}" data-tab="sessions">白名单与会话</button>
        <button type="button" class="tab ${state.tab === 'diagnostics' ? 'active' : ''}" data-tab="diagnostics">诊断</button>
      </div>

      ${bodyHtml}
    </div>
  `;

  bindEvents();
}

function bindEvents() {
  document.getElementById('btn-refresh')?.addEventListener('click', refreshDashboard);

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
  document.getElementById('btn-save-pair-bot-uin')?.addEventListener('click', handleSavePairBotUin);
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
}

// Register handlers BEFORE connecting so no notification is missed
app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    state.dashboard = result.structuredContent;
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  render();
  await app.connect();
  const caps = app.getHostCapabilities();
  state.canOpenLinks = Boolean(caps?.openLinks);

  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  if (!state.dashboard) {
    await refreshDashboard();
  }
}

init().catch((err) => {
  setToast('err', `MCP App 初始化失败：${err.message}`);
});
