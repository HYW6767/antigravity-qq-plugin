import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { QQBridgeCore } from '../src/bridge-core.mjs';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { deriveEd25519KeyPair, signWebhookValidation } from '../src/crypto-ed25519.mjs';
import { StateStore } from '../src/state-store.mjs';
import { createIpcServer, createWebhookServer } from '../src/webhook-server.mjs';

function listenOnRandomPort(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

test('webhook server handles op:13 validation, rejects bad sig, and dispatches valid op:0', async () => {
  const secret = 'webhook_test_secret_abc';
  const config = structuredClone(DEFAULT_CONFIG);
  config.qq.clientSecret = secret;
  config.security.allowedOpenIds = ['USER_1'];
  config.antigravity.autoFallbackReply = false;
  config.behavior.replyAggregateSilenceMs = 0;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-webhook-test-'));
  const store = new StateStore(path.join(tmpDir, 'state.json'));

  const sent = [];
  const created = [];
  const bridge = new QQBridgeCore({
    config,
    store,
    qqApi: {
      async sendC2CMessage(msg) {
        sent.push(msg);
        return { id: 'ok' };
      },
    },
    antigravity: {
      hasLocalServer: true,
      async createConversation(req) {
        created.push(req);
        return { conversationId: 'conv-webhook-1' };
      },
    },
    logger: { log() {}, warn() {}, error() {} },
  });

  const webhookServer = createWebhookServer({
    config,
    bridge,
    logger: { log() {}, warn() {}, error() {} },
  });
  const ipcServer = createIpcServer({
    bridge,
    logger: { log() {}, warn() {}, error() {} },
  });

  const webhookPort = await listenOnRandomPort(webhookServer);
  const ipcPort = await listenOnRandomPort(ipcServer);

  try {
    // 1. Health check
    const healthRes = await fetch(`http://127.0.0.1:${webhookPort}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);

    // 2. op: 13 URL validation challenge
    const challengeRes = await fetch(`http://127.0.0.1:${webhookPort}/qq/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        op: 13,
        d: { plain_token: 'TOKEN_XYZ', event_ts: '1725442341' },
      }),
    });
    assert.equal(challengeRes.status, 200);
    const challengeJson = await challengeRes.json();
    assert.equal(challengeJson.plain_token, 'TOKEN_XYZ');
    assert.equal(
      challengeJson.signature,
      signWebhookValidation('1725442341', 'TOKEN_XYZ', secret)
    );

    // 3. op: 0 with invalid signature -> 401
    const badRes = await fetch(`http://127.0.0.1:${webhookPort}/qq/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature-Timestamp': '1725442400',
        'X-Signature-Ed25519': '0'.repeat(128),
      },
      body: JSON.stringify({ op: 0, t: 'C2C_MESSAGE_CREATE', d: {} }),
    });
    assert.equal(badRes.status, 401);

    // 4. op: 0 with valid Ed25519 signature -> 200 and dispatches to Antigravity
    const eventBody = JSON.stringify({
      op: 0,
      id: 'evt-wh-1',
      t: 'C2C_MESSAGE_CREATE',
      d: {
        id: 'msg-wh-1',
        content: '你好 Antigravity',
        author: { user_openid: 'USER_1' },
      },
    });
    const ts = '1725442500';
    const { privateKey } = deriveEd25519KeyPair(secret);
    const sig = crypto
      .sign(null, Buffer.from(`${ts}${eventBody}`, 'utf8'), privateKey)
      .toString('hex');

    const okRes = await fetch(`http://127.0.0.1:${webhookPort}/qq/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature-Timestamp': ts,
        'X-Signature-Ed25519': sig,
      },
      body: eventBody,
    });
    assert.equal(okRes.status, 200);

    // Wait briefly for async dispatch
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(created.length, 1);
    assert.match(created[0].prompt, /你好 Antigravity/);

    // 5. Local IPC reply endpoint sends via QQApiClient & marks msg_id replied
    const ipcReplyRes = await fetch(`http://127.0.0.1:${ipcPort}/ipc/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        openid: 'USER_1',
        content: '收到！正在处理中。',
        msgId: 'msg-wh-1',
      }),
    });
    assert.equal(ipcReplyRes.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].msgId, 'msg-wh-1');
    assert.equal(sent[0].msgSeq, 1);
    assert.equal(store.hasRepliedToMsg('msg-wh-1'), true);
  } finally {
    webhookServer.close();
    ipcServer.close();
  }
});
