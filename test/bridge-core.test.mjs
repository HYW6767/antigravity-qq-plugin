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

  // Non-existent or retired element codenames should be rejected without overwriting current model
  for (const [id, content] of [
    ['cn-bad1', '/model 氮'],
    ['cn-bad2', '/model 锂'],
    ['cn-bad3', '/model 氧'],
    ['cn-bad4', '/model 氩'],
    ['cn-bad5', '/model Ar'],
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

test('supports /model Gemini Helium (氦) matching without -4- segment and omitted version normalization', async () => {
  const { bridge, store } = makeDeps();

  const cases = [
    ['he1', '/model 氦', 'gemini-helium-medium'],
    ['he2', '/model He', 'gemini-helium-medium'],
    ['he3', '/model he high', 'gemini-helium-high'],
    ['he4', '/model 氦高', 'gemini-helium-high'],
    ['he5', '/model 氦超高', 'gemini-helium-xhigh'],
    ['he6', '/model 氦 低', 'gemini-helium-low'],
    ['he7', '/model Gemini 氦 high', 'gemini-helium-high'],
    ['he8', '/model Gemini4 氦', 'gemini-helium-medium'],
    ['he9', '/model GEMINI-HELIUM-HIGH', 'gemini-helium-high'],
    ['he10', '/model gemini-helium', 'gemini-helium-medium'],
    ['he11', '/model helum', 'gemini-helium-medium'],
    ['he12', '/model Gemini 氢', 'gemini-4-hydrogen-medium'],
    ['he13', '/model gemini he xhigh', 'gemini-helium-xhigh'],
  ];

  for (const [id, content, expected] of cases) {
    await bridge.handleDispatchEvent({
      op: 0,
      t: 'C2C_MESSAGE_CREATE',
      id: `evt-${id}`,
      d: { id, content, author: { user_openid: 'OPENID_OWNER' } },
    });
    assert.equal(
      store.getSession('OPENID_OWNER').model,
      expected,
      `Expected ${content} -> ${expected}`
    );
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

test('AntigravityClient.readTranscriptProgress tracks background task completion and ignores IsDaemon tasks', () => {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-bg-progress-test-'));
  const convId = 'conv-bg-1';
  const logsDir = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, 'transcript.jsonl');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');

  const baseRecords = [
    { step_index: 90, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '上一轮回复' },
    { step_index: 91, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '查额度' },
    {
      step_index: 94,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: '',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'agy usage', IsDaemon: false } }],
    },
    {
      step_index: 95,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Command running.\n\nTool is running as a background task with task id: ${convId}/task-95.`,
    },
    {
      step_index: 96,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: '正在查询 Antigravity 额度，请稍等。',
    },
  ];
  fs.writeFileSync(
    transcriptPath,
    baseRecords.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8'
  );

  const client = new AntigravityClient({ appDataDir });
  const phase1 = client.readTranscriptProgress(convId, 90);
  assert.equal(phase1.lastUserStep, 91);
  assert.deepEqual(phase1.pendingTaskIds, [`${convId}/task-95`]);
  assert.deepEqual(phase1.latestReply, {
    stepIndex: 96,
    content: '正在查询 Antigravity 额度，请稍等。',
  });

  // Task finishes while step 95 STILL retains status: "RUNNING" in transcript.jsonl
  const phase2Records = [
    ...baseRecords,
    {
      step_index: 97,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      content: `Task id "${convId}/task-95" finished with result:\nquota=100%`,
    },
    {
      step_index: 98,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: '截断...',
      truncated_fields: ['content'],
    },
  ];
  fs.writeFileSync(
    transcriptPath,
    phase2Records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    fullPath,
    JSON.stringify({
      step_index: 98,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: '当前 Antigravity 剩余额度为 100%。',
    }) + '\n',
    'utf8'
  );

  const phase2 = client.readTranscriptProgress(convId, 90);
  assert.deepEqual(phase2.pendingTaskIds, []);
  assert.equal(phase2.lastTaskFinishedStep, 97);
  assert.deepEqual(phase2.latestReply, {
    stepIndex: 98,
    content: '当前 Antigravity 剩余额度为 100%。',
  });

  // Daemon background command should NOT block follow-up watching
  const daemonRecords = [
    ...phase2Records,
    { step_index: 99, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '启动服务' },
    {
      step_index: 100,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: '',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true } }],
    },
    {
      step_index: 101,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${convId}/task-101.`,
    },
    { step_index: 102, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '服务已在后台启动。' },
  ];
  fs.writeFileSync(
    transcriptPath,
    daemonRecords.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8'
  );
  const daemonPhase = client.readTranscriptProgress(convId, 98);
  assert.deepEqual(daemonPhase.pendingTaskIds, []);
  assert.equal(daemonPhase.latestReply?.content, '服务已在后台启动。');
});

test('keeps watching pending background task after forwarding intermediate reply and forwards final result', async () => {
  const { bridge, store, sentMessages, antigravity } = makeDeps();
  bridge.config.antigravity.maxWaitMs = 500;

  let pollCall = 0;
  antigravity.waitUntilIdle = async () => {
    pollCall += 1;
    await new Promise((r) => setTimeout(r, 5));
    return { timedOut: false, runState: 'RUN_STATE_IDLE' };
  };
  antigravity.readTranscriptProgress = () => {
    if (pollCall === 1) {
      return {
        lastUserStep: 91,
        latestReply: { stepIndex: 96, content: '正在查询 Antigravity 额度，请稍等。' },
        pendingTaskIds: ['conv-1/task-95'],
        lastTaskFinishedStep: -1,
      };
    }
    if (pollCall === 2) {
      // Simulate intermediate idle poll while background task is still running
      return {
        lastUserStep: 91,
        latestReply: { stepIndex: 96, content: '正在查询 Antigravity 额度，请稍等。' },
        pendingTaskIds: ['conv-1/task-95'],
        lastTaskFinishedStep: -1,
      };
    }
    return {
      lastUserStep: 91,
      latestReply: { stepIndex: 98, content: '查询完成：剩余额度 80%。' },
      pendingTaskIds: [],
      lastTaskFinishedStep: 97,
    };
  };

  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-bg-1',
    d: { id: 'msg-bg-1', content: '查额度', author: { user_openid: 'OPENID_OWNER' } },
  });

  assert.equal(pollCall, 3);
  assert.equal(store.hasRepliedToMsg('msg-bg-1'), true);
  assert.deepEqual(
    sentMessages.map((m) => ({ content: m.content, msgId: m.msgId, msgSeq: m.msgSeq })),
    [
      { content: '正在查询 Antigravity 额度，请稍等。', msgId: 'msg-bg-1', msgSeq: 1 },
      { content: '查询完成：剩余额度 80%。', msgId: 'msg-bg-1', msgSeq: 2 },
    ]
  );
});

test('skips auto-forwarding follow-up PLANNER_RESPONSE if agent manually pushed via MCP during Turn 2', async () => {
  const { bridge, sentMessages, antigravity } = makeDeps();
  bridge.config.antigravity.maxWaitMs = 500;
  bridge.config.behavior.replyAggregateSilenceMs = 0;

  let pollCall = 0;
  antigravity.waitUntilIdle = async () => {
    pollCall += 1;
    if (pollCall === 2) {
      await bridge.enqueueAggregatedReply({
        openid: 'OPENID_OWNER',
        msgId: 'msg-bg-dedup',
        content: '主动推送：额度还剩 80%。',
      });
    }
    return { timedOut: false, runState: 'RUN_STATE_IDLE' };
  };
  antigravity.readTranscriptProgress = () => {
    if (pollCall === 1) {
      return {
        lastUserStep: 10,
        latestReply: { stepIndex: 12, content: '正在执行耗时命令，请稍等。' },
        pendingTaskIds: ['conv-1/task-11'],
        lastTaskFinishedStep: -1,
      };
    }
    return {
      lastUserStep: 10,
      latestReply: { stepIndex: 14, content: '主动推送：额度还剩 80%。' },
      pendingTaskIds: [],
      lastTaskFinishedStep: 13,
    };
  };

  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-bg-dedup',
    d: { id: 'msg-bg-dedup', content: '查额度', author: { user_openid: 'OPENID_OWNER' } },
  });

  assert.equal(pollCall, 2);
  assert.deepEqual(
    sentMessages.map((m) => m.content),
    ['正在执行耗时命令，请稍等。', '主动推送：额度还剩 80%。']
  );
});

test('aborts old background watcher cleanly when superseded by a newer QQ message', async () => {
  const { bridge, sentMessages, antigravity } = makeDeps();
  bridge.config.antigravity.maxWaitMs = 2000;

  // Seed active session so both messages share the same conversationId
  bridge.store.setSession('OPENID_OWNER', {
    conversationId: 'conv-shared-watcher',
    title: '[QQ] 测试',
    projectId: 'proj-default',
    model: 'flash',
  });

  let releaseFirstWait;
  let callIndex = 0;
  antigravity.waitUntilIdle = async (_convId, { signal }) => {
    callIndex += 1;
    if (callIndex === 1) {
      return { timedOut: false, runState: 'RUN_STATE_IDLE' };
    }
    if (callIndex === 2) {
      await new Promise((resolve) => {
        releaseFirstWait = resolve;
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return { timedOut: false, aborted: true, runState: 'RUN_STATE_CANCELLING' };
    }
    return { timedOut: false, runState: 'RUN_STATE_IDLE' };
  };

  antigravity.readTranscriptProgress = () => {
    if (callIndex <= 2) {
      return {
        lastUserStep: 1,
        latestReply: { stepIndex: 3, content: '第一条的中间回复' },
        pendingTaskIds: ['conv-shared-watcher/task-2'],
        lastTaskFinishedStep: -1,
      };
    }
    return {
      lastUserStep: 4,
      latestReply: { stepIndex: 5, content: '第二条的新回复' },
      pendingTaskIds: [],
      lastTaskFinishedStep: -1,
    };
  };

  const firstDispatch = bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-sup-1',
    d: { id: 'msg-sup-1', content: '第一个任务', author: { user_openid: 'OPENID_OWNER' } },
  });

  // Yield until first watcher reaches poll #2 and blocks on abort signal
  await new Promise((r) => setTimeout(r, 20));

  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-sup-2',
    d: { id: 'msg-sup-2', content: '第二个消息', author: { user_openid: 'OPENID_OWNER' } },
  });
  if (releaseFirstWait) releaseFirstWait();
  await firstDispatch;

  assert.deepEqual(
    sentMessages.map((m) => m.content),
    ['第一条的中间回复', '第二条的新回复']
  );
});
