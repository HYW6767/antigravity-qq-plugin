import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QQBridgeCore } from '../src/bridge-core.mjs';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { StateStore } from '../src/state-store.mjs';
import { createIpcServer } from '../src/webhook-server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const HOOK_SCRIPT = path.join(ROOT, 'scripts', 'pre-tool-approval.mjs');

function makeDeps(approvalOverrides = {}, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-approval-test-'));
  const store = new StateStore(path.join(dir, 'state.json'));
  const sentMessages = [];

  const qqApi = {
    async sendC2CMessage(payload) {
      sentMessages.push(payload);
      return { id: `sent-${sentMessages.length}` };
    },
    async sendC2CFile() {
      throw new Error('should not send file for approval');
    },
  };

  const antigravity = {
    hasLocalServer: true,
    latestStep: 0,
    replyText: '普通回复',
    async createConversation() {
      return { conversationId: 'conv-created' };
    },
    async sendUserMessage() {
      return { conversationId: 'conv-qq-1' };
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
  config.security.allowedOpenIds = extra.allowedOpenIds ?? ['OPENID_OWNER'];
  config.approval = {
    ...config.approval,
    ...approvalOverrides,
  };
  config.antigravity.pollIntervalMs = 5;
  config.antigravity.maxWaitMs = 50;

  const bridge = new QQBridgeCore({
    config,
    qqApi,
    antigravity,
    store,
    logger: { log() {}, warn() {}, error() {} },
  });

  if (extra.seedSession !== false) {
    store.setSession('OPENID_OWNER', {
      conversationId: 'conv-qq-1',
      title: '[QQ] 测试',
      projectId: 'proj-default',
      model: 'flash',
      lastMsgId: 'msg-last-1',
    });
  }

  return { dir, store, bridge, sentMessages, config };
}

function runHookScript({ configPath, stdinPayload }) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [HOOK_SCRIPT],
      {
        env: { ...process.env, QQ_BRIDGE_CONFIG: configPath },
        timeout: 10000,
      },
      (err, stdout, stderr) => {
        resolve({ code: err ? err.code : 0, stdout: String(stdout), stderr: String(stderr) });
      }
    );
    child.stdin.write(JSON.stringify(stdinPayload));
    child.stdin.end();
  });
}

test('requestToolApproval skips when disabled, tool unmatched, or internal QQ tool', async () => {
  const { bridge, sentMessages } = makeDeps({ enabled: false });
  const r1 = await bridge.requestToolApproval({
    toolCall: { name: 'run_command', args: { CommandLine: 'ls' } },
    conversationId: 'conv-qq-1',
  });
  assert.equal(r1.decision, 'allow');
  assert.equal(sentMessages.length, 0);

  bridge.config.approval.enabled = true;
  bridge.config.approval.tools = ['run_command'];

  const r2 = await bridge.requestToolApproval({
    toolCall: { name: 'read_file', args: { Path: 'a.txt' } },
    conversationId: 'conv-qq-1',
  });
  assert.equal(r2.decision, 'allow');

  const r3 = await bridge.requestToolApproval({
    toolCall: { name: 'mcp_qq-bridge_qq-bridge-mcp_qq_reply_message', args: { content: 'hi' } },
    conversationId: 'conv-qq-1',
  });
  assert.equal(r3.decision, 'allow');
  assert.equal(sentMessages.length, 0);
});

test('onlyActiveQQSession skips desktop conversations when true and routes when false', async () => {
  const { bridge, sentMessages } = makeDeps({
    enabled: true,
    onlyActiveQQSession: true,
    tools: ['run_command'],
  });
  const desktopRes = await bridge.requestToolApproval({
    toolCall: { name: 'run_command', args: { CommandLine: 'echo desktop' } },
    conversationId: 'conv-desktop-999',
  });
  assert.equal(desktopRes.decision, 'allow');
  assert.equal(sentMessages.length, 0);

  bridge.config.approval.onlyActiveQQSession = false;
  const reqPromise = bridge.requestToolApproval({
    toolCall: { name: 'run_command', args: { CommandLine: 'echo desktop' } },
    conversationId: 'conv-desktop-999',
    timeoutMs: 2000,
  });
  assert.equal(sentMessages.length, 1);
  assert.match(sentMessages[0].content, /echo desktop/);

  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-ap-dt',
    d: { id: 'msg-ap-dt', content: '同意', author: { user_openid: 'OPENID_OWNER' } },
  });
  const decision = await reqPromise;
  assert.equal(decision.decision, 'auto_approve');
});

test('approves, denies, and delegates pending tool calls to desktop via QQ replies', async () => {
  const { bridge, sentMessages } = makeDeps({ enabled: true, tools: ['run_command'] });

  // 1. Approve
  const p1 = bridge.requestToolApproval({
    toolCall: { name: 'run_command', args: { CommandLine: 'npm test', toolSummary: 'Run tests' } },
    conversationId: 'conv-qq-1',
    timeoutMs: 2000,
  });
  assert.match(sentMessages.at(-1).content, /待批准操作 #/);
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-a1',
    d: { id: 'msg-a1', content: 'y', author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.equal((await p1).decision, 'auto_approve');

  // 2. Deny
  const p2 = bridge.requestToolApproval({
    toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf temp' } },
    conversationId: 'conv-qq-1',
    timeoutMs: 2000,
  });
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-a2',
    d: { id: 'msg-a2', content: '拒绝', author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.equal((await p2).decision, 'deny');

  // 3. Desktop fallback (ask)
  const p3 = bridge.requestToolApproval({
    toolCall: { name: 'run_command', args: { CommandLine: 'git push' } },
    conversationId: 'conv-qq-1',
    timeoutMs: 2000,
  });
  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-a3',
    d: { id: 'msg-a3', content: '电脑确认', author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.equal((await p3).decision, 'ask');
  assert.equal(bridge.pendingApprovals.size, 0);
});

test('supports targeting specific pending approval by explicit ID and leaves normal "ok" alone when idle', async () => {
  const { bridge, sentMessages } = makeDeps({ enabled: true, tools: ['run_command'] });

  // Normal "ok" with no pending approval should pass through to Antigravity dispatch
  const normalRes = await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-normal-ok',
    d: { id: 'msg-normal-ok', content: 'ok', author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.notEqual(normalRes.command, 'approval');

  const p1 = bridge.requestToolApproval({
    toolCall: { name: 'run_command', args: { CommandLine: 'cmd-1' } },
    conversationId: 'conv-qq-1',
    timeoutMs: 2000,
  });
  const p2 = bridge.requestToolApproval({
    toolCall: { name: 'run_command', args: { CommandLine: 'cmd-2' } },
    conversationId: 'conv-qq-1',
    timeoutMs: 2000,
  });
  const [id1, id2] = [...bridge.pendingApprovals.keys()];
  assert.notEqual(id1, id2);

  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-id-1',
    d: { id: 'msg-id-1', content: `拒绝 ${id1}`, author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.equal((await p1).decision, 'deny');
  assert.equal(bridge.pendingApprovals.has(id2), true);

  await bridge.handleDispatchEvent({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    id: 'evt-id-2',
    d: { id: 'msg-id-2', content: `同意 ${id2}`, author: { user_openid: 'OPENID_OWNER' } },
  });
  assert.equal((await p2).decision, 'auto_approve');
  assert.ok(sentMessages.some((m) => m.content.includes(`已拒绝 #${id1}`)));
  assert.ok(sentMessages.some((m) => m.content.includes(`已批准 #${id2}`)));
});

test('times out fail-closed (deny) by default and honors onTimeout=ask', async () => {
  const denyCase = makeDeps({ enabled: true, tools: ['run_command'], onTimeout: 'deny' });
  const rDeny = await denyCase.bridge.requestToolApproval({
    toolCall: { name: 'run_command', args: { CommandLine: 'slow-cmd' } },
    conversationId: 'conv-qq-1',
    timeoutMs: 40,
  });
  assert.equal(rDeny.decision, 'deny');
  assert.equal(rDeny.timedOut, true);
  assert.equal(denyCase.bridge.pendingApprovals.size, 0);

  const askCase = makeDeps({ enabled: true, tools: ['run_command'], onTimeout: 'ask' });
  const rAsk = await askCase.bridge.requestToolApproval({
    toolCall: { name: 'run_command', args: { CommandLine: 'slow-cmd' } },
    conversationId: 'conv-qq-1',
    timeoutMs: 40,
  });
  assert.equal(rAsk.decision, 'ask');
  assert.equal(rAsk.timedOut, true);
});

test('pre-tool-approval.mjs fast-allows when disabled, fails closed when Sidecar offline, and proxies live decisions', async () => {
  const { dir, bridge, config } = makeDeps({ enabled: false, tools: ['run_command'] });
  const cfgPath = path.join(dir, 'config.json');

  // 1. Disabled -> fast allow, exit 0
  fs.writeFileSync(cfgPath, JSON.stringify(config), 'utf8');
  const disabledRun = await runHookScript({
    configPath: cfgPath,
    stdinPayload: { toolCall: { name: 'run_command', args: { CommandLine: 'ls' } }, conversationId: 'conv-qq-1' },
  });
  assert.equal(disabledRun.code, 0);
  assert.equal(JSON.parse(disabledRun.stdout).decision, 'allow');

  // 2. Enabled + Sidecar unreachable -> fail-closed deny, exit 0
  config.approval.enabled = true;
  config.ipc.port = 19991;
  fs.writeFileSync(cfgPath, JSON.stringify(config), 'utf8');
  const offlineRun = await runHookScript({
    configPath: cfgPath,
    stdinPayload: { toolCall: { name: 'run_command', args: { CommandLine: 'ls' } }, conversationId: 'conv-qq-1' },
  });
  assert.equal(offlineRun.code, 0);
  assert.equal(JSON.parse(offlineRun.stdout).decision, 'deny');

  // 3. Enabled + live IPC server -> forwards QQ approval decision
  const ipcServer = createIpcServer({ bridge, configPath: cfgPath });
  await new Promise((resolve) => ipcServer.listen(0, '127.0.0.1', resolve));
  const port = ipcServer.address().port;
  config.ipc.port = port;
  bridge.config.approval.enabled = true;
  fs.writeFileSync(cfgPath, JSON.stringify(config), 'utf8');

  try {
    const livePromise = runHookScript({
      configPath: cfgPath,
      stdinPayload: { toolCall: { name: 'run_command', args: { CommandLine: 'node -v' } }, conversationId: 'conv-qq-1' },
    });

    // Wait briefly until pending approval is registered
    for (let i = 0; i < 40 && bridge.pendingApprovals.size === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(bridge.pendingApprovals.size, 1);

    await bridge.handleDispatchEvent({
      op: 0,
      t: 'C2C_MESSAGE_CREATE',
      id: 'evt-live-ap',
      d: { id: 'msg-live-ap', content: '同意', author: { user_openid: 'OPENID_OWNER' } },
    });

    const liveRun = await livePromise;
    assert.equal(liveRun.code, 0);
    assert.equal(JSON.parse(liveRun.stdout).decision, 'auto_approve');
  } finally {
    await new Promise((resolve) => ipcServer.close(resolve));
  }
});
