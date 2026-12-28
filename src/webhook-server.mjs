import http from 'node:http';
import { loadConfig } from './config.mjs';
import { signWebhookValidation, verifyWebhookSignature } from './crypto-ed25519.mjs';

function readRawBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, body) {
  const data = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

/**
 * Create the QQ Official Bot Webhook HTTP server.
 * Handles:
 *  - GET /healthz
 *  - POST <webhookPath> (op:13 Ed25519 challenge validation & op:0 signed event dispatch)
 */
export function createWebhookServer({ config, bridge, logger = console }) {
  const webhookPath = config.qq.webhook?.path || '/qq/webhook';
  const clientSecret = config.qq.clientSecret;

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/healthz') {
      return sendJson(res, 200, bridge.getStatusSnapshot());
    }

    if (req.method === 'POST' && urlPath === webhookPath) {
      let rawBody;
      try {
        rawBody = await readRawBody(req);
      } catch (err) {
        return sendJson(res, 413, { error: err.message });
      }

      let payload;
      try {
        payload = JSON.parse(rawBody.toString('utf8'));
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body' });
      }

      // op: 13 — QQ Webhook URL Validation Challenge
      if (payload?.op === 13) {
        const plainToken = payload?.d?.plain_token;
        const eventTs = payload?.d?.event_ts;
        if (!plainToken || !eventTs) {
          return sendJson(res, 400, { error: 'Missing plain_token or event_ts' });
        }
        try {
          const signature = signWebhookValidation(eventTs, plainToken, clientSecret);
          return sendJson(res, 200, {
            plain_token: plainToken,
            signature,
          });
        } catch (err) {
          logger.error('[qq-bridge] Failed to sign op:13 validation:', err);
          return sendJson(res, 500, { error: 'Validation signing failed' });
        }
      }

      // Verify Ed25519 signature on incoming QQ event pushes
      const sigHex = req.headers['x-signature-ed25519'];
      const timestamp = req.headers['x-signature-timestamp'];
      const valid = verifyWebhookSignature(timestamp, rawBody, sigHex, clientSecret);
      if (!valid) {
        logger.warn('[qq-bridge] Rejected webhook request with invalid Ed25519 signature');
        return sendJson(res, 401, { error: 'Invalid Ed25519 signature' });
      }

      // Respond immediately (QQ requires < 3s response) and process asynchronously
      sendJson(res, 200, { ok: true });

      if (payload?.op === 0) {
        Promise.resolve(bridge.handleDispatchEvent(payload)).catch((err) => {
          logger.error('[qq-bridge] Error handling webhook dispatch:', err);
        });
      }
      return;
    }

    return sendJson(res, 404, { error: 'Not found' });
  });

  return server;
}

/**
 * Create the localhost-only IPC HTTP server used by the MCP server to send
 * replies through the sidecar (keeping msg_seq & replied state synchronized).
 */
export function createIpcServer({ bridge, configPath, onReloadConfig, logger = console }) {
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/ipc/status') {
      return sendJson(res, 200, bridge.getStatusSnapshot());
    }

    if (req.method === 'POST' && urlPath === '/ipc/reply') {
      let body;
      try {
        const raw = await readRawBody(req);
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body' });
      }

      const { openid, content, msgId, callerConversationId, immediate } = body || {};
      if (!content) {
        return sendJson(res, 400, { error: 'content is required' });
      }

      try {
        let result;
        if (immediate) {
          const auth = bridge.resolveAndAuthorizePush({ openid, callerConversationId });
          if (!auth.ok) {
            return sendJson(res, 403, { ok: false, error: auth.error });
          }
          const effectiveMsgId = msgId || bridge.store.getSession(auth.openid)?.lastMsgId;
          result = await bridge.sendReply({
            openid: auth.openid,
            content,
            msgId: effectiveMsgId,
          });
        } else {
          result = await bridge.enqueueAggregatedReply({
            openid,
            content,
            msgId,
            callerConversationId,
          });
        }
        return sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        logger.error('[qq-bridge] IPC reply failed:', err);
        const status = /已关闭/.test(err.message) ? 403 : 500;
        return sendJson(res, status, { ok: false, error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/ipc/send-file') {
      let body;
      try {
        const raw = await readRawBody(req);
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body' });
      }

      const { openid, filePath, url, fileType, caption, msgId, callerConversationId } = body || {};
      if (!filePath && !url) {
        return sendJson(res, 400, { error: 'filePath or url is required' });
      }

      try {
        const result = await bridge.sendFile({
          openid,
          filePath,
          url,
          fileType,
          caption,
          msgId,
          callerConversationId,
        });
        return sendJson(res, 200, result);
      } catch (err) {
        logger.error('[qq-bridge] IPC send-file failed:', err);
        const status = /已关闭/.test(err.message) ? 403 : 500;
        return sendJson(res, status, { ok: false, error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/ipc/reload-config') {
      try {
        const fresh = loadConfig(configPath || bridge.configPath);
        bridge.reloadConfig(fresh.config);
        if (typeof onReloadConfig === 'function') {
          await onReloadConfig(fresh.config);
        }
        return sendJson(res, 200, { ok: true, reloaded: true });
      } catch (err) {
        logger.error('[qq-bridge] IPC reload-config failed:', err);
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }

    if (req.method === 'POST' && urlPath === '/ipc/diagnostics/clear') {
      bridge.clearDiagnostics();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && urlPath === '/ipc/clear-session') {
      let body;
      try {
        const raw = await readRawBody(req);
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body' });
      }
      const { openid } = body || {};
      if (!openid) {
        return sendJson(res, 400, { error: 'openid is required' });
      }
      bridge.store.clearConversation(openid);
      return sendJson(res, 200, { ok: true, openid });
    }

    if (req.method === 'POST' && urlPath === '/ipc/pairing/start') {
      let body = {};
      try {
        const raw = await readRawBody(req);
        if (raw.length > 0) body = JSON.parse(raw.toString('utf8'));
      } catch {
        body = {};
      }
      const claimMode = body?.claimMode !== false;
      const pairing = bridge.store.createPairingSession(10 * 60 * 1000, { claimMode });
      return sendJson(res, 200, { ok: true, pairing });
    }

    if (req.method === 'POST' && urlPath === '/ipc/pairing/cancel') {
      bridge.store.cancelPairing();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && urlPath === '/ipc/approvals') {
      return sendJson(res, 200, {
        ok: true,
        pendingApprovals: bridge.getPendingApprovalsSnapshot(),
      });
    }

    if (req.method === 'POST' && urlPath === '/ipc/approval/request') {
      let body = {};
      try {
        const raw = await readRawBody(req);
        if (raw.length > 0) body = JSON.parse(raw.toString('utf8'));
      } catch {
        return sendJson(res, 400, { ok: false, decision: 'deny', error: 'Invalid JSON body' });
      }
      try {
        const result = await bridge.requestToolApproval(body);
        return sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        logger.error('[qq-bridge] IPC approval request failed:', err);
        const fallback = bridge.getApprovalConfig().onTimeout === 'ask' ? 'ask' : 'deny';
        return sendJson(res, 500, {
          ok: false,
          decision: fallback,
          reason: `Sidecar 审批处理异常：${err.message}`,
        });
      }
    }

    return sendJson(res, 404, { error: 'Not found' });
  });

  return server;
}
