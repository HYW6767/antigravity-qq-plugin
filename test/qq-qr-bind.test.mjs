import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { handleRequest, setBindManagerForTest } from '../src/mcp-server.mjs';
import {
  BindStatus,
  buildConnectUrl,
  decryptBindSecret,
  generateBindKey,
  QQBindManager,
} from '../src/qq-qr-bind.mjs';

function encryptAes256Gcm(plaintext, keyBase64) {
  const key = Buffer.from(keyBase64, 'base64');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, encrypted, tag]).toString('base64');
}

test('decryptBindSecret decrypts QQ Open Platform AES-256-GCM payload accurately', () => {
  const key = generateBindKey();
  const secret = 'QQ_REAL_APP_SECRET_987654321';
  const encrypted = encryptAes256Gcm(secret, key);
  assert.equal(decryptBindSecret(encrypted, key), secret);
});

test('QQBindManager handles create_bind_task, PENDING, COMPLETED (decrypt), and EXPIRED', async () => {
  let capturedKey = null;
  let pollCallCount = 0;

  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith('/lite/create_bind_task')) {
      capturedKey = body.key;
      return {
        ok: true,
        status: 200,
        async json() {
          return { retcode: 0, data: { task_id: 'task_abc_123' } };
        },
      };
    }
    if (url.endsWith('/lite/poll_bind_result')) {
      pollCallCount += 1;
      if (pollCallCount === 1) {
        return {
          ok: true,
          status: 200,
          async json() {
            return { retcode: 0, data: { status: BindStatus.PENDING } };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            retcode: 0,
            data: {
              status: BindStatus.COMPLETED,
              bot_appid: '102998877',
              bot_encrypt_secret: encryptAes256Gcm('DECRYPTED_BOT_SECRET', capturedKey),
            },
          };
        },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const mgr = new QQBindManager({ fetchImpl: mockFetch });
  const started = await mgr.start();
  assert.equal(started.taskId, 'task_abc_123');
  assert.equal(started.connectUrl, buildConnectUrl('task_abc_123'));
  assert.equal('key' in started, false);

  const p1 = await mgr.poll('task_abc_123');
  assert.equal(p1.status, 'pending');

  const p2 = await mgr.poll('task_abc_123');
  assert.equal(p2.status, 'completed');
  assert.equal(p2.appId, '102998877');
  assert.equal(p2.clientSecret, 'DECRYPTED_BOT_SECRET');

  // Task is removed once completed
  const p3 = await mgr.poll('task_abc_123');
  assert.equal(p3.status, 'expired');
});

test('MCP tools qq_app_start_qr_bind and qq_app_poll_qr_bind save decrypted credentials without leaking secret', async () => {
  let capturedKey = null;
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith('/lite/create_bind_task')) {
      capturedKey = body.key;
      return {
        ok: true,
        status: 200,
        async json() {
          return { retcode: 0, data: { task_id: 'task_mcp_99' } };
        },
      };
    }
    if (url.endsWith('/lite/poll_bind_result')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            retcode: 0,
            data: {
              status: BindStatus.COMPLETED,
              bot_appid: '1900112233',
              bot_encrypt_secret: encryptAes256Gcm('TOP_SECRET_FROM_QQ', capturedKey),
            },
          };
        },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-qr-mcp-test-'));
  const prevCfg = process.env.QQ_BRIDGE_CONFIG;
  const prevData = process.env.QQ_BRIDGE_DATA_DIR;
  process.env.QQ_BRIDGE_CONFIG = path.join(tmpDir, 'config.json');
  process.env.QQ_BRIDGE_DATA_DIR = tmpDir;

  setBindManagerForTest(new QQBindManager({ fetchImpl: mockFetch }));

  try {
    const startRes = await handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'qq_app_start_qr_bind', arguments: {} },
    });
    assert.equal(startRes.result.structuredContent.ok, true);
    assert.equal(startRes.result.structuredContent.taskId, 'task_mcp_99');
    assert.match(
      startRes.result.structuredContent.connectUrl,
      /^https:\/\/q\.qq\.com\/qqbot\/openclaw\/connect\.html\?task_id=task_mcp_99/
    );

    const pollRes = await handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'qq_app_poll_qr_bind',
        arguments: { taskId: 'task_mcp_99' },
      },
    });
    assert.equal(pollRes.result.structuredContent.status, 'completed');
    assert.equal(pollRes.result.structuredContent.appId, '1900112233');
    // Must NEVER leak decrypted clientSecret in MCP response
    assert.equal(JSON.stringify(pollRes).includes('TOP_SECRET_FROM_QQ'), false);

    // Must be persisted to config.json on disk with websocket mode for QR-bound bots
    const saved = JSON.parse(fs.readFileSync(process.env.QQ_BRIDGE_CONFIG, 'utf8'));
    assert.equal(saved.qq.appId, '1900112233');
    assert.equal(saved.qq.clientSecret, 'TOP_SECRET_FROM_QQ');
    assert.equal(saved.qq.mode, 'websocket');
  } finally {
    setBindManagerForTest(new QQBindManager());
    if (prevCfg === undefined) delete process.env.QQ_BRIDGE_CONFIG;
    else process.env.QQ_BRIDGE_CONFIG = prevCfg;
    if (prevData === undefined) delete process.env.QQ_BRIDGE_DATA_DIR;
    else process.env.QQ_BRIDGE_DATA_DIR = prevData;
  }
});
