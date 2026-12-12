import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ensureProjectForFolder,
  getProjectDisplayName,
  isHiddenSidecarProject,
  listAntigravityProjects,
  pathToFolderUri,
} from '../src/antigravity-projects.mjs';
import { QQBridgeCore } from '../src/bridge-core.mjs';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { evaluatePreToolUse } from '../src/permission-hook.mjs';
import { StateStore } from '../src/state-store.mjs';
import { createIpcServer } from '../src/webhook-server.mjs';

test('ensureProjectForFolder registers a real left-sidebar project and ignores hidden sidecar projects', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-proj-test-'));
  const projectsDir = path.join(tmpDir, 'projects');
  const workspaceDir = path.join(tmpDir, 'my-qq-workspace');
  fs.mkdirSync(projectsDir, { recursive: true });

  // Simulate hidden sidecar project
  fs.writeFileSync(
    path.join(projectsDir, 'sidecar-uuid-1.json'),
    JSON.stringify({
      id: 'sidecar-uuid-1',
      name: 'qq-bridge/qq-bridge',
      sidecar: { sidecarId: 'qq-bridge/qq-bridge' },
    }),
    'utf8'
  );
  assert.equal(isHiddenSidecarProject('sidecar-uuid-1', projectsDir), true);

  const created = ensureProjectForFolder(workspaceDir, { projectsDir });
  assert.ok(created.id);
  assert.equal(created.name, 'my-qq-workspace');
  assert.equal(created.folderUri, pathToFolderUri(workspaceDir));
  assert.equal(fs.existsSync(workspaceDir), true);
  assert.equal(isHiddenSidecarProject(created.id, projectsDir), false);
  assert.equal(getProjectDisplayName(created.id, projectsDir), 'my-qq-workspace');

  // Calling again reuses the exact same project ID
  const second = ensureProjectForFolder(workspaceDir, { projectsDir });
  assert.equal(second.id, created.id);

  const visible = listAntigravityProjects({ includeSidecars: false, projectsDir });
  assert.equal(visible.length, 1);
  assert.equal(visible[0].id, created.id);
});

test('PreToolUse hook enforces turbo (allow), readonly (deny), and desktop pass-through ({})', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hook-test-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  const store = new StateStore(path.join(tmpDir, 'state.json'));

  store.setSession('USER_TURBO', {
    conversationId: 'conv-turbo-1',
    lockedPermissionPreset: 'turbo',
  });
  store.setSession('USER_RO', {
    conversationId: 'conv-ro-1',
    lockedPermissionPreset: 'readonly',
  });

  const prevCfg = process.env.QQ_BRIDGE_CONFIG;
  const prevData = process.env.QQ_BRIDGE_DATA_DIR;
  process.env.QQ_BRIDGE_CONFIG = cfgPath;
  process.env.QQ_BRIDGE_DATA_DIR = tmpDir;

  try {
    // 1. Desktop (non-QQ) conversation -> explicit allow (required by PreToolUse contract)
    const desktopRes = await evaluatePreToolUse({
      conversationId: 'conv-desktop-999',
      toolCall: { name: 'run_command', args: { CommandLine: 'dir' } },
    });
    assert.deepEqual(desktopRes, { decision: 'allow' });

    // 2. QQ turbo session -> allow run_command automatically
    const turboRes = await evaluatePreToolUse({
      conversationId: 'conv-turbo-1',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
    });
    assert.equal(turboRes.decision, 'allow');

    // 3. QQ readonly session -> allow read_file & call_mcp_tool(qq_reply_message), deny run_command
    const roRead = await evaluatePreToolUse({
      conversationId: 'conv-ro-1',
      toolCall: { name: 'read_file', args: { Path: 'README.md' } },
    });
    assert.equal(roRead.decision, 'allow');

    const roMcpReply = await evaluatePreToolUse({
      conversationId: 'conv-ro-1',
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: '"qq-bridge_qq-bridge-mcp"', ToolName: '"qq_reply_message"' },
      },
    });
    assert.equal(roMcpReply.decision, 'allow');

    const roCmd = await evaluatePreToolUse({
      conversationId: 'conv-ro-1',
      toolCall: { name: 'run_command', args: { CommandLine: 'del foo' } },
    });
    assert.equal(roCmd.decision, 'deny');
  } finally {
    if (prevCfg === undefined) delete process.env.QQ_BRIDGE_CONFIG;
    else process.env.QQ_BRIDGE_CONFIG = prevCfg;
    if (prevData === undefined) delete process.env.QQ_BRIDGE_DATA_DIR;
    else process.env.QQ_BRIDGE_DATA_DIR = prevData;
  }
});

test('ask preset pushes permission confirmation to mobile QQ and resolves on user reply (允许 / 拒绝 / 总是允许)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-approve-test-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  const store = new StateStore(path.join(tmpDir, 'state.json'));

  const sent = [];
  const config = structuredClone(DEFAULT_CONFIG);
  config.security.allowedOpenIds = ['MOBILE_OWNER'];
  config.permissions.preset = 'ask';
  config.antigravity.autoFallbackReply = false;

  store.setSession('MOBILE_OWNER', {
    conversationId: 'conv-ask-1',
    lockedPermissionPreset: 'ask',
    lastMsgId: 'msg-orig-1',
  });

  const bridge = new QQBridgeCore({
    config,
    dataDir: tmpDir,
    store,
    qqApi: {
      async sendC2CMessage(msg) {
        sent.push(msg);
        return { id: `bot-${sent.length}` };
      },
    },
    antigravity: { hasLocalServer: true },
    logger: { log() {}, warn() {}, error() {} },
  });

  const ipcServer = createIpcServer({
    bridge,
    logger: { log() {}, warn() {}, error() {} },
  });
  const ipcPort = await new Promise((resolve) => {
    ipcServer.listen(0, '127.0.0.1', () => resolve(ipcServer.address().port));
  });
  config.ipc.port = ipcPort;
  fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2), 'utf8');

  const prevCfg = process.env.QQ_BRIDGE_CONFIG;
  const prevData = process.env.QQ_BRIDGE_DATA_DIR;
  process.env.QQ_BRIDGE_CONFIG = cfgPath;
  process.env.QQ_BRIDGE_DATA_DIR = tmpDir;

  try {
    // 1. Trigger PreToolUse hook for run_command -> pushes confirmation to QQ
    const hookPromise = evaluatePreToolUse({
      conversationId: 'conv-ask-1',
      toolCall: { id: 'tc1', name: 'run_command', args: { CommandLine: 'npm test' } },
      cwd: 'F:\\Projects\\demo',
    });

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sent.length, 1);
    assert.match(sent[0].content, /权限确认请求/);
    assert.match(sent[0].content, /npm test/);

    // 2. User replies "允许" on mobile QQ -> hook immediately resolves with allow
    await bridge.handleDispatchEvent({
      op: 0,
      t: 'C2C_MESSAGE_CREATE',
      id: 'evt-allow-1',
      d: { id: 'msg-allow-1', content: '允许', author: { user_openid: 'MOBILE_OWNER' } },
    });
    const decision1 = await hookPromise;
    assert.equal(decision1.decision, 'allow');

    // 3. Second call -> user replies "拒绝"
    const hookPromise2 = evaluatePreToolUse({
      conversationId: 'conv-ask-1',
      toolCall: { id: 'tc2', name: 'write_file', args: { Path: 'a.txt' } },
    });
    await new Promise((r) => setTimeout(r, 40));
    await bridge.handleDispatchEvent({
      op: 0,
      t: 'C2C_MESSAGE_CREATE',
      id: 'evt-deny-1',
      d: { id: 'msg-deny-1', content: '拒绝', author: { user_openid: 'MOBILE_OWNER' } },
    });
    const decision2 = await hookPromise2;
    assert.equal(decision2.decision, 'deny');

    // 4. Third call -> user replies "总是允许" -> fourth call auto-allows with no QQ prompt!
    const hookPromise3 = evaluatePreToolUse({
      conversationId: 'conv-ask-1',
      toolCall: { id: 'tc3', name: 'run_command', args: { CommandLine: 'echo 1' } },
    });
    await new Promise((r) => setTimeout(r, 40));
    await bridge.handleDispatchEvent({
      op: 0,
      t: 'C2C_MESSAGE_CREATE',
      id: 'evt-always-1',
      d: { id: 'msg-always-1', content: '总是允许', author: { user_openid: 'MOBILE_OWNER' } },
    });
    const decision3 = await hookPromise3;
    assert.equal(decision3.decision, 'allow');

    const sentCountBefore = sent.length;
    const decision4 = await evaluatePreToolUse({
      conversationId: 'conv-ask-1',
      toolCall: { id: 'tc4', name: 'run_command', args: { CommandLine: 'echo 2' } },
    });
    assert.equal(decision4.decision, 'allow');
    assert.equal(sent.length, sentCountBefore); // No extra prompt!
  } finally {
    ipcServer.close();
    if (prevCfg === undefined) delete process.env.QQ_BRIDGE_CONFIG;
    else process.env.QQ_BRIDGE_CONFIG = prevCfg;
    if (prevData === undefined) delete process.env.QQ_BRIDGE_DATA_DIR;
    else process.env.QQ_BRIDGE_DATA_DIR = prevData;
  }
});
