import path from 'node:path';
import { AntigravityClient } from './antigravity-client.mjs';
import { QQBridgeCore } from './bridge-core.mjs';
import { loadConfig, validateConfig } from './config.mjs';
import { QQApiClient } from './qq-api.mjs';
import { StateStore } from './state-store.mjs';
import { createIpcServer, createWebhookServer } from './webhook-server.mjs';
import { QQWebSocketClient } from './ws-client.mjs';

async function main() {
  const { config: initialConfig, configPath, dataDir } = loadConfig();
  const stateFile = path.join(dataDir, 'state.json');
  const store = new StateStore(stateFile);

  const qqApi = new QQApiClient({
    appId: initialConfig.qq.appId,
    clientSecret: initialConfig.qq.clientSecret,
    sandbox: initialConfig.qq.sandbox,
  });

  const antigravity = new AntigravityClient();
  const bridge = new QQBridgeCore({
    config: initialConfig,
    configPath,
    dataDir,
    qqApi,
    antigravity,
    store,
  });

  let webhookServer = null;
  let wsClient = null;
  let activeTransportKey = null;

  async function stopTransport() {
    if (wsClient) {
      wsClient.stop();
      wsClient = null;
    }
    if (webhookServer) {
      await new Promise((resolve) => webhookServer.close(() => resolve()));
      webhookServer = null;
    }
    activeTransportKey = null;
  }

  async function applyTransportConfig(cfg) {
    // Update live QQApiClient credentials & endpoint immediately
    const credsChanged =
      qqApi.appId !== cfg.qq.appId ||
      qqApi.clientSecret !== cfg.qq.clientSecret ||
      qqApi.apiBase !==
        (cfg.qq.sandbox
          ? 'https://sandbox.api.sgroup.qq.com'
          : 'https://api.sgroup.qq.com');

    if (credsChanged) {
      qqApi.appId = cfg.qq.appId;
      qqApi.clientSecret = cfg.qq.clientSecret;
      qqApi.apiBase = cfg.qq.sandbox
        ? 'https://sandbox.api.sgroup.qq.com'
        : 'https://api.sgroup.qq.com';
      qqApi._accessToken = null;
      qqApi._tokenExpiresAt = 0;
    }

    const errors = validateConfig(cfg);
    if (errors.length > 0) {
      await stopTransport();
      bridge.setTransportStatus({
        state: 'offline',
        detail: `等待配置：${errors.join('；')}`,
        botUsername: null,
      });
      console.warn('[qq-bridge] Plugin is waiting for valid configuration:');
      for (const err of errors) {
        console.warn(`  - ${err}`);
      }
      console.warn(
        `[qq-bridge] Open the QQ Bridge console to scan QR / enter AppID, or edit ${configPath}.`
      );
      return;
    }

    const nextKey = JSON.stringify({
      mode: cfg.qq.mode,
      appId: cfg.qq.appId,
      clientSecret: cfg.qq.clientSecret,
      sandbox: cfg.qq.sandbox,
      webhook: cfg.qq.webhook,
    });

    if (nextKey === activeTransportKey) {
      return;
    }

    await stopTransport();

    if (cfg.qq.mode === 'webhook') {
      webhookServer = createWebhookServer({ config: cfg, bridge });
      await new Promise((resolve, reject) => {
        webhookServer.once('error', reject);
        webhookServer.listen(cfg.qq.webhook.port, cfg.qq.webhook.host, () => {
          const url = `http://${cfg.qq.webhook.host}:${cfg.qq.webhook.port}${cfg.qq.webhook.path}`;
          console.log(`[qq-bridge] QQ Webhook server listening on ${url}`);
          bridge.setTransportStatus({
            state: 'listening',
            detail: `本地 Webhook 监听中（${url}，需配置公网 HTTPS 回调后才能收消息）`,
            botUsername: null,
          });
          resolve();
        });
      });
    } else if (cfg.qq.mode === 'websocket') {
      wsClient = new QQWebSocketClient({ qqApi, bridge });
      await wsClient.start();
    }

    activeTransportKey = nextKey;
  }

  // Always start localhost IPC server so MCP tools & UI console work immediately
  const ipcServer = createIpcServer({
    bridge,
    configPath,
    onReloadConfig: applyTransportConfig,
  });

  await new Promise((resolve) => {
    ipcServer.listen(initialConfig.ipc.port, initialConfig.ipc.host, () => {
      console.log(
        `[qq-bridge] Local IPC server listening on http://${initialConfig.ipc.host}:${initialConfig.ipc.port}`
      );
      resolve();
    });
  });

  await applyTransportConfig(initialConfig);

  const shutdown = () => {
    console.log('[qq-bridge] Shutting down...');
    stopTransport().finally(() => {
      ipcServer?.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[qq-bridge] Fatal startup error:', err);
  process.exit(1);
});
