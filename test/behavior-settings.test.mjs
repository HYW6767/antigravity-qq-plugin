import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { QQBridgeCore } from '../src/bridge-core.mjs';
import { DEFAULT_CHANNEL_CONTEXT_PROMPT, DEFAULT_CONFIG } from '../src/config.mjs';
import { StateStore } from '../src/state-store.mjs';

function makeBridge(configPatch = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-behavior-test-'));
  const store = new StateStore(path.join(tmpDir, 'state.json'));

  const sentText = [];
  const sentFiles = [];
  const created = [];
  const followUps = [];

  const config = structuredClone(DEFAULT_CONFIG);
  config.security.allowedOpenIds = ['OWNER_1'];
  config.antigravity.autoFallbackReply = false;
  if (configPatch.permissions) Object.assign(config.permissions, configPatch.permissions);
  if (configPatch.behavior) Object.assign(config.behavior, configPatch.behavior);

  const qqApi = {
    async sendC2CMessage(msg) {
      sentText.push(msg);
      return { id: `txt-${sentText.length}` };
    },
    async sendC2CFile(file) {
      sentFiles.push(file);
      return { id: `file-${sentFiles.length}` };
    },
  };

  const antigravity = {
    hasLocalServer: true,
    async createConversation(req) {
      created.push(req);
      return { conversationId: `conv-${created.length}-0000` };
    },
    async sendUserMessage(req) {
      followUps.push(req);
      return { conversationId: req.conversationId };
    },
    getLatestStepIndex() {
      return 0;
    },
  };

  const bridge = new QQBridgeCore({
    config,
    dataDir: tmpDir,
    qqApi,
    antigravity,
    store,
    logger: { log() {}, warn() {}, error() {} },
  });

  return { bridge, store, config, sentText, sentFiles, created, followUps, tmpDir };
}

test('permission preset locks on first turn and hot-reload only affects subsequent new sessions', async () => {
  const { bridge, store, config, created, followUps } = makeBridge({
    permissions: { preset: 'turbo' },
  });

  // First turn locks session at 'turbo'
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'p1',
    d: { id: 'm1', content: '第一句', author: { user_openid: 'OWNER_1' } },
  });
  assert.equal(created[0].profile, 'turbo');
  assert.equal(store.getSession('OWNER_1').lockedPermissionPreset, 'turbo');

  // Hot-reload permission preset to 'ask' (profile='default')
  const updated = structuredClone(config);
  updated.permissions.preset = 'ask';
  bridge.reloadConfig(updated);

  // Existing session stays locked at 'turbo'
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'p2',
    d: { id: 'm2', content: '第二句', author: { user_openid: 'OWNER_1' } },
  });
  assert.match(followUps[0].content, /permission=turbo/);

  // New session picks up 'ask' (profile='default')
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'p3',
    d: { id: 'm3', content: '/new', author: { user_openid: 'OWNER_1' } },
  });
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'p4',
    d: { id: 'm4', content: '新对话第一句', author: { user_openid: 'OWNER_1' } },
  });
  assert.equal(created[1].profile, 'default');
  assert.equal(store.getSession('OWNER_1').lockedPermissionPreset, 'ask');
});

test('allowOtherSessionsPush controls whether non-QQ sessions can push to QQ', async () => {
  const { bridge, store, config, sentText } = makeBridge({
    behavior: { allowOtherSessionsPush: true, replyAggregateSilenceMs: 0 },
  });
  store.setSession('OWNER_1', { conversationId: 'qq-conv-1' });

  // Enabled by default -> other PC conversation can push without specifying openid
  await bridge.enqueueAggregatedReply({
    content: '电脑任务已完成',
    callerConversationId: 'desktop-conv-99',
  });
  assert.equal(sentText.length, 1);
  assert.equal(sentText[0].openid, 'OWNER_1');

  // Turn off via hot-reload -> other conversation is blocked and logged as failed
  const updated = structuredClone(config);
  updated.behavior.allowOtherSessionsPush = false;
  bridge.reloadConfig(updated);

  await assert.rejects(
    () =>
      bridge.enqueueAggregatedReply({
        openid: 'OWNER_1',
        content: '尝试越权推送',
        callerConversationId: 'desktop-conv-99',
      }),
    /已关闭「允许其他会话推送到 QQ」/
  );
  assert.equal(bridge.getStatusSnapshot().stats.failed >= 1, true);

  // Bound QQ conversation itself is still allowed
  await bridge.enqueueAggregatedReply({
    openid: 'OWNER_1',
    content: '本会话正常回复',
    callerConversationId: 'qq-conv-1',
  });
  assert.equal(sentText.length, 2);
});

test('attachment merge window merges image + subsequent text into one submission', async () => {
  const { bridge, created } = makeBridge({
    behavior: { attachmentMergeWindowMs: 120, autoProcessAttachmentsOnTimeout: true },
  });

  // 1. User sends image first (no text)
  const r1 = await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'att-1',
    d: {
      id: 'ma1',
      content: '',
      attachments: [{ filename: 'shot.png', content_type: 'image/png', url: 'https://img/1.png' }],
      author: { user_openid: 'OWNER_1' },
    },
  });
  assert.equal(r1.bufferedAttachments, 1);
  assert.equal(created.length, 0);

  // 2. User sends text within 120ms -> combined into ONE dispatch
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'att-2',
    d: { id: 'ma2', content: '这张图报什么错？', author: { user_openid: 'OWNER_1' } },
  });
  assert.equal(created.length, 1);
  assert.match(created[0].prompt, /shot\.png/);
  assert.match(created[0].prompt, /这张图报什么错/);
});

test('autoProcessAttachmentsOnTimeout=true auto-dispatches; false waits until text arrives', async () => {
  // Case A: autoProcess = true
  const a = makeBridge({
    behavior: { attachmentMergeWindowMs: 40, autoProcessAttachmentsOnTimeout: true },
  });
  await a.bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'auto-1',
    d: {
      id: 'm1',
      content: '',
      attachments: [{ filename: 'a.png', content_type: 'image/png', url: 'https://img/a.png' }],
      author: { user_openid: 'OWNER_1' },
    },
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(a.created.length, 1);
  assert.match(a.created[0].prompt, /a\.png/);

  // Case B: autoProcess = false -> holds attachment until text arrives (never discards)
  const b = makeBridge({
    behavior: { attachmentMergeWindowMs: 30, autoProcessAttachmentsOnTimeout: false },
  });
  await b.bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'wait-1',
    d: {
      id: 'm1',
      content: '',
      attachments: [{ filename: 'b.png', content_type: 'image/png', url: 'https://img/b.png' }],
      author: { user_openid: 'OWNER_1' },
    },
  });
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(b.created.length, 0);

  await b.bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'wait-2',
    d: { id: 'm2', content: '现在才发文字', author: { user_openid: 'OWNER_1' } },
  });
  assert.equal(b.created.length, 1);
  assert.match(b.created[0].prompt, /b\.png/);
  assert.match(b.created[0].prompt, /现在才发文字/);
});

test('maxReplyChars sends .md file when exceeded and unlimited when 0', async () => {
  const { bridge, sentFiles, sentText, config } = makeBridge({
    behavior: { maxReplyChars: 50, replyAggregateSilenceMs: 0 },
  });

  const longText = '这是一段超过五十个字符的长回复内容。'.repeat(6);
  const res = await bridge.sendReply({ openid: 'OWNER_1', content: longText, msgId: 'm1' });
  assert.equal(res.sentAsFile, true);
  assert.equal(sentFiles.length, 1);
  assert.equal(sentFiles[0].fileType, 4);
  assert.match(sentFiles[0].fileName, /\.md$/);
  assert.equal(Buffer.from(sentFiles[0].fileData, 'base64').toString('utf8'), longText);

  // Set maxReplyChars = 0 (unlimited) -> sends full text without truncation or file conversion
  const updated = structuredClone(config);
  updated.behavior.maxReplyChars = 0;
  bridge.reloadConfig(updated);

  const res2 = await bridge.sendReply({ openid: 'OWNER_1', content: longText, msgId: 'm2' });
  assert.equal(res2.sentAsFile, false);
  assert.equal(sentText.length, 1);
  assert.equal(sentText[0].content, longText);
});

test('replyAggregateSilenceMs merges rapid replies into a single QQ message', async () => {
  const { bridge, sentText } = makeBridge({
    behavior: { replyAggregateSilenceMs: 50, maxReplyChars: 1500 },
  });

  const p1 = bridge.enqueueAggregatedReply({ openid: 'OWNER_1', content: '第一段进度' });
  await new Promise((r) => setTimeout(r, 15));
  const p2 = bridge.enqueueAggregatedReply({ openid: 'OWNER_1', content: '第二段结论' });

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(sentText.length, 1);
  assert.equal(sentText[0].content, '第一段进度\n\n第二段结论');
  assert.equal(r1.aggregatedCount, 2);
  assert.equal(r2.aggregatedCount, 2);
});

test('channelContextPrompt and sessionFolderPath are injected and diagnostics track in/out/clear', async () => {
  const { bridge, created } = makeBridge({
    behavior: {
      sessionFolderPath: 'F:\\Projects\\demo-app',
    },
  });

  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'ctx-1',
    d: { id: 'mc1', content: '检查状态', author: { user_openid: 'OWNER_1' } },
  });

  assert.equal(created.length, 1);
  assert.ok(created[0].prompt.includes(DEFAULT_CHANNEL_CONTEXT_PROMPT));
  assert.ok(created[0].prompt.includes('workspace=F:\\Projects\\demo-app'));

  const snap = bridge.getStatusSnapshot();
  assert.ok(snap.stats.received >= 1);
  assert.ok(snap.recentLogs.length >= 2);

  bridge.clearDiagnostics();
  assert.equal(bridge.getStatusSnapshot().recentLogs.length, 0);
  assert.equal(bridge.getStatusSnapshot().stats.received, 0);
});
