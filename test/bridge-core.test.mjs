import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AntigravityClient } from '../src/antigravity-client.mjs';
import { QQBridgeCore } from '../src/bridge-core.mjs';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { StateStore } from '../src/state-store.mjs';

function makeTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-test-'));
  return {
    dir,
    store: new StateStore(path.join(dir, 'state.json')),
  };
}

function makeDeps(overrides = {}) {
  const { dir, store } = makeTempStore();
  const sentMessages = [];
  const createdConversations = [];
  const followUps = [];
  const cancelledIds = [];

  const conversationsDb = overrides.conversationsDb || [
    {
      id: 'e716f0aa-1111-4000-8000-000000000001',
      metadata: { projectId: 'proj-default' },
      annotations: { title: '默认项目任务A' },
      state: { runState: 'RUN_STATE_IDLE' },
    },
    {
      id: 'a1b2c3dd-2222-4000-8000-000000000002',
      metadata: { projectId: 'proj-default' },
      annotations: { title: '默认项目任务B' },
      state: { runState: 'RUN_STATE_IDLE' },
    },
    {
      id: 'ff9900ee-3333-4000-8000-000000000003',
      metadata: { projectId: 'proj-other' },
      annotations: { title: '其他项目修复' },
      state: { runState: 'RUN_STATE_RUNNING' },
    },
  ];

  const qqApi = {
    async sendC2CMessage(msg) {
      const id = `bot-msg-${sentMessages.length + 1}`;
      sentMessages.push({ ...msg, sentId: id });
      return { id };
    },
  };

  const antigravity = {
    hasLocalServer: true,
    latestStep: 0,
    replyText: '来自 Antigravity 的自动回复',
    async createConversation(req) {
      createdConversations.push(req);
      const id = `cc000${createdConversations.length}-0000-4000-8000-000000000000`;
      conversationsDb.unshift({
        id,
        metadata: { projectId: req.projectId || 'proj-default' },
        annotations: { title: req.title || '新对话' },
        state: { runState: 'RUN_STATE_IDLE' },
      });
      return { conversationId: id };
    },
    async sendUserMessage(req) {
      followUps.push(req);
      return { conversationId: req.conversationId };
    },
    async listConversations({ projectId } = {}) {
      if (projectId) {
        return conversationsDb.filter((c) => c.metadata?.projectId === projectId);
      }
      return [...conversationsDb];
    },
    async getConversation(id) {
      return (
        conversationsDb.find((c) => c.id === id) || {
          id,
          metadata: { projectId: 'proj-default' },
          annotations: { title: '未知' },
          state: { runState: 'RUN_STATE_IDLE' },
        }
      );
    },
    async cancelConversation(id) {
      cancelledIds.push(id);
      return { ok: true };
    },
    async waitUntilIdle() {
      return { timedOut: false, runState: 'RUN_STATE_IDLE' };
    },
    getLatestStepIndex() {
      return this.latestStep;
    },
    readLatestAssistantReply() {
      return this.replyText;
    },
  };

  const config = structuredClone(DEFAULT_CONFIG);
  config.security.allowedOpenIds = overrides.allowedOpenIds ?? ['OPENID_OWNER'];
  config.antigravity.projectId = overrides.projectId ?? 'proj-default';
  config.antigravity.autoFallbackReply = overrides.autoFallbackReply ?? true;
  config.antigravity.pollIntervalMs = 10;
  config.antigravity.maxWaitMs = 100;

  const bridge = new QQBridgeCore({
    config,
    qqApi,
    antigravity,
    store,
    logger: { log() {}, warn() {}, error() {} },
  });

  return {
    dir,
    store,
    bridge,
    sentMessages,
    createdConversations,
    followUps,
    cancelledIds,
    antigravity,
    config,
  };
}

test('ignores non-C2C events (strictly C2C private chat only)', async () => {
  const { bridge, sentMessages, createdConversations } = makeDeps();
  const res = await bridge.handleDispatchEvent({
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    id: 'evt-group-1',
    d: { id: 'msg-1', content: 'hello', author: { member_openid: 'OPENID_OWNER' } },
  });
  assert.equal(res.ignored, true);
  assert.equal(sentMessages.length, 0);
  assert.equal(createdConversations.length, 0);
});

test('supports /pair QR pairing flow to auto-authorize owner OpenID', async () => {
  const { bridge, store, sentMessages, config } = makeDeps({ allowedOpenIds: [] });
  const pairing = store.createPairingSession(10 * 60 * 1000, { claimMode: false });

  const res = await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-pair-1',
    d: {
      id: 'msg-p1',
      content: `/pair ${pairing.code}`,
      author: { user_openid: 'NEW_PAIRED_USER' },
    },
  });
  assert.equal(res.paired, true);
  assert.ok(config.security.allowedOpenIds.includes('NEW_PAIRED_USER'));
  assert.equal(store.getPairingSession().pairedOpenId, 'NEW_PAIRED_USER');
  assert.match(sentMessages.at(-1).content, /配对成功/);
});

test('supports 2-minute one-tap owner claim and auto-closes claim window immediately', async () => {
  const { bridge, store, sentMessages, config } = makeDeps({ allowedOpenIds: [] });
  store.createPairingSession(10 * 60 * 1000, { claimMode: true });

  // Owner sends any normal message ("你好") -> automatically whitelisted & window closed
  const r1 = await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-claim-1',
    d: { id: 'mc1', content: '你好', author: { user_openid: 'OWNER_QQ' } },
  });
  assert.equal(r1.command, 'owner_claim');
  assert.equal(r1.paired, true);
  assert.ok(config.security.allowedOpenIds.includes('OWNER_QQ'));
  assert.equal(store.getPairingSession().claimMode, false);
  assert.match(sentMessages.at(-1).content, /认主绑定成功/);

  // A second stranger messaging immediately after is rejected
  const r2 = await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-claim-2',
    d: { id: 'mc2', content: '你好', author: { user_openid: 'STRANGER_QQ' } },
  });
  assert.equal(r2.ignored, true);
  assert.equal(r2.reason, 'unauthorized');
});

test('supports /new [标题], default fixed project, and /current', async () => {
  const { bridge, sentMessages, createdConversations } = makeDeps();

  // /new with explicit title creates conversation in default project
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-new-1',
    d: { id: 'm1', content: '/new 修复登录页', author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.equal(createdConversations.length, 1);
  assert.equal(createdConversations[0].title, '修复登录页');
  assert.equal(createdConversations[0].projectId, 'proj-default');
  assert.match(sentMessages.at(-1).content, /修复登录页/);

  // /current shows active conversation details
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-cur-1',
    d: { id: 'm2', content: '/current', author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.match(sentMessages.at(-1).content, /修复登录页/);
  assert.match(sentMessages.at(-1).content, /proj-default/);

  // /new without title clears session so next chat auto-generates title
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-new-2',
    d: { id: 'm4', content: '/new', author: { user_openid: 'OPENID_OWNER' } },
  });
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-chat-1',
    d: { id: 'm5', content: '帮我分析构建失败原因', author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.equal(createdConversations.length, 2);
  assert.match(createdConversations[1].title, /帮我分析构建失败原因/);
  assert.equal(createdConversations[1].projectId, 'proj-default');
});

test('supports /list, /list all, folder entry, quoted /switch <编号>, and cross-project /switch <6位id>', async () => {
  const { bridge, store, sentMessages } = makeDeps();

  // /list lists only default project conversations with 6-char id at line end
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-list-1',
    d: { id: 'ml1', content: '/list', author: { user_openid: 'OPENID_OWNER' } },
  });
  const listMsg = sentMessages.at(-1);
  assert.match(listMsg.content, /默认项目任务A\s+e716f0/);
  assert.doesNotMatch(listMsg.content, /其他项目修复/);

  // /list all lists all folders across projects
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-list-all',
    d: { id: 'ml2', content: '/list all', author: { user_openid: 'OPENID_OWNER' } },
  });
  const folderListMsg = sentMessages.at(-1);
  assert.match(folderListMsg.content, /proj-default/);
  assert.match(folderListMsg.content, /proj-other/);

  // Reply with folder name to enter 'proj-other'
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-enter-folder',
    d: { id: 'ml3', content: 'proj-other', author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.match(sentMessages.at(-1).content, /其他项目修复\s+ff9900/);

  // Switch by 6-char ID across projects directly
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-sw-id',
    d: { id: 'ml4', content: '/switch ff9900', author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.equal(
    store.getSession('OPENID_OWNER').conversationId,
    'ff9900ee-3333-4000-8000-000000000003'
  );
  assert.equal(store.getSession('OPENID_OWNER').projectId, 'proj-other');

  // Quote the OLD /list message and reply '2' -> switches to item #2 from THAT snapshot (never expires!)
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-sw-quote',
    d: {
      id: 'ml5',
      content: '2',
      message_reference: { message_id: listMsg.sentId },
      author: { user_openid: 'OPENID_OWNER' },
    },
  });
  assert.equal(
    store.getSession('OPENID_OWNER').conversationId,
    'a1b2c3dd-2222-4000-8000-000000000002'
  );
});

test('supports /model (list, by index, by name, and custom model ID)', async () => {
  const { bridge, store, sentMessages } = makeDeps();

  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-m1',
    d: { id: 'mm1', content: '/model', author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.match(sentMessages.at(-1).content, /1\. Flash/);
  assert.match(sentMessages.at(-1).content, /2\. Pro/);

  // Switch by index
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-m2',
    d: { id: 'mm2', content: '/model 2', author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.equal(store.getSession('OPENID_OWNER').model, 'pro');

  // Switch by explicit model ID
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-m3',
    d: { id: 'mm3', content: '/model gemini-3.8-flash-high', author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.equal(store.getSession('OPENID_OWNER').model, 'gemini-3.8-flash-high');
});

test('supports /model fuzzy matching (prefix, separators, subsequence, typos, Chinese) and rejects unknown text', async () => {
  const { bridge, store, sentMessages } = makeDeps();

  const cases = [
    ['fm1', '/model fl', 'flash'],
    ['fm2', '/model pr', 'pro'],
    ['fm3', '/model flash-lite', 'flash_lite'],
    ['fm4', '/model flash lite', 'flash_lite'],
    ['fm5', '/model flite', 'flash_lite'],
    ['fm6', '/model 极速', 'flash_lite'],
    ['fm7', '/model 推理', 'pro'],
    ['fm8', '/model fash', 'flash'],
    ['fm9', '/model proo', 'pro'],
  ];

  for (const [id, content, expected] of cases) {
    await bridge.handleDispatchEvent({
      op: 0,
      t: 'C2C_MESSAGE_CREATE',
      id: `evt-${id}`,
      d: { id, content, author: { user_openid: 'OPENID_OWNER' } },
    });
    assert.equal(store.getSession('OPENID_OWNER').model, expected, `Expected ${content} -> ${expected}`);
  }

  // Bogus unmatched input should not overwrite the current valid model
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-fm-bad',
    d: { id: 'fm-bad', content: '/model 随便乱打', author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.equal(store.getSession('OPENID_OWNER').model, 'pro');
  assert.match(sentMessages.at(-1).content, /未找到与/);
});

test('supports /model Chinese element/tier adaptation and case-insensitive normalization', async () => {
  const { bridge, store, sentMessages } = makeDeps();

  const cases = [
    ['cn1', '/model Gemini4 氢 high', 'gemini-4-hydrogen-high'],
    ['cn2', '/model Gemini4氢高', 'gemini-4-hydrogen-high'],
    ['cn3', '/model 双子4 氢 高', 'gemini-4-hydrogen-high'],
    ['cn4', '/model G4 氢 high', 'gemini-4-hydrogen-high'],
    ['cn5', '/model GEMINI-4-HYGRODEN-HIGH', 'gemini-4-hydrogen-high'],
    ['cn6', '/model Gemini 4 氖 中', 'gemini-4-neon-medium'],
    ['cn7', '/model Gemini 4 Neon Medium', 'gemini-4-neon-medium'],
    ['cn8', '/model GEMINI 3.8 FLASH HIGH', 'gemini-3.8-flash-high'],
    ['cn9', '/model FLASH', 'flash'],
    ['cn10', '/model Pro', 'pro'],
    ['cn11', '/model Flash-Lite', 'flash_lite'],
    ['cn12', '/model 氢', 'gemini-4-hydrogen-medium'],
    ['cn13', '/model 氢高', 'gemini-4-hydrogen-high'],
    ['cn14', '/model 氢 high', 'gemini-4-hydrogen-high'],
    ['cn15', '/model 氖', 'gemini-4-neon-medium'],
    ['cn16', '/model 氖中', 'gemini-4-neon-medium'],
    ['cn17', '/model H', 'gemini-4-hydrogen-medium'],
    ['cn18', '/model Ne high', 'gemini-4-neon-high'],
    ['cn19', '/model hygroden', 'gemini-4-hydrogen-medium'],
    ['cn20', '/model 碳', 'gemini-4-carbon-medium'],
    ['cn21', '/model C high', 'gemini-4-carbon-high'],
    ['cn22', '/model 氩', 'gemini-4-argon-medium'],
    ['cn23', '/model Ar', 'gemini-4-argon-medium'],
    ['cn24', '/model gemini-4-carbon', 'gemini-4-carbon-medium'],
    ['cn25', '/model 氢超高', 'gemini-4-hydrogen-xhigh'],
  ];

  for (const [id, content, expected] of cases) {
    await bridge.handleDispatchEvent({
      op: 0,
      t: 'C2C_MESSAGE_CREATE',
      id: `evt-${id}`,
      d: { id, content, author: { user_openid: 'OPENID_OWNER' } },
    });
    assert.equal(store.getSession('OPENID_OWNER').model, expected, `Expected ${content} -> ${expected}`);
  }

  assert.match(sentMessages[0].content, /gemini-4-hydrogen-high/);

  // Non-existent element codenames should be rejected without overwriting current model
  for (const [id, content] of [
    ['cn-bad1', '/model 氮'],
    ['cn-bad2', '/model 氦'],
    ['cn-bad3', '/model 氧'],
  ]) {
    await bridge.handleDispatchEvent({
      op: 0,
      t: 'C2C_MESSAGE_CREATE',
      id: `evt-${id}`,
      d: { id, content, author: { user_openid: 'OPENID_OWNER' } },
    });
    assert.equal(store.getSession('OPENID_OWNER').model, 'gemini-4-hydrogen-xhigh');
    assert.match(sentMessages.at(-1).content, /未找到与/);
  }
});

test('skips auto-fallback reply if MCP already replied to the msg_id', async () => {
  const { bridge, store, sentMessages, antigravity } = makeDeps();
  antigravity.waitUntilIdle = async () => {
    await bridge.sendReply({
      openid: 'OPENID_OWNER',
      msgId: 'msg-mcp-1',
      content: 'MCP 主动发送的回复',
    });
    return { timedOut: false, runState: 'RUN_STATE_IDLE' };
  };

  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-mcp-1',
    d: { id: 'msg-mcp-1', content: '测试 MCP 回复', author: { user_openid: 'OPENID_OWNER' } },
  });

  assert.equal(store.hasRepliedToMsg('msg-mcp-1'), true);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].content, 'MCP 主动发送的回复');
});

test('AntigravityClient.readLatestAssistantReply mirrors exact PLANNER_RESPONSE and reads full transcript when truncated', () => {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-transcript-test-'));
  const convId = 'conv-mirror-1';
  const logsDir = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  // Compact transcript: USER_INPUT -> PLANNER_RESPONSE -> GENERIC tool output -> truncated PLANNER_RESPONSE
  const compactLines = [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '你好' }),
    JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '第一句中间输出' }),
    JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', content: 'RAW TOOL OUTPUT SHOULD BE IGNORED' }),
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: '截断版本...',
      truncated_fields: ['content'],
    }),
    JSON.stringify({ step_index: 4, source: 'MODEL', type: 'GENERIC', content: 'TRAILING GENERIC OUTPUT' }),
  ];
  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), compactLines.join('\n') + '\n', 'utf8');

  const fullLines = [
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: '这是完整的最终回复正文，与 Antigravity 聊天框完全一致。',
    }),
  ];
  fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), fullLines.join('\n') + '\n', 'utf8');

  const client = new AntigravityClient({ appDataDir });
  const reply = client.readLatestAssistantReply(convId, -1);
  assert.equal(reply, '这是完整的最终回复正文，与 Antigravity 聊天框完全一致。');
});
