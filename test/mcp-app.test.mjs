import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { handleRequest } from '../src/mcp-server.mjs';

test('MCP server advertises resources capability and serves self-contained MCP App HTML', async () => {
  const initRes = await handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05' },
  });
  assert.ok(initRes.result.capabilities.tools);
  assert.ok(initRes.result.capabilities.resources);

  const listRes = await handleRequest({
    jsonrpc: '2.0',
    id: 2,
    method: 'resources/list',
    params: {},
  });
  assert.equal(listRes.result.resources.length, 1);
  assert.equal(listRes.result.resources[0].uri, 'ui://qq-bridge/console.html');
  assert.equal(listRes.result.resources[0].mimeType, 'text/html;profile=mcp-app');

  const readRes = await handleRequest({
    jsonrpc: '2.0',
    id: 3,
    method: 'resources/read',
    params: { uri: 'ui://qq-bridge/console.html' },
  });
  const html = readRes.result.contents[0].text;
  assert.equal(readRes.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /QQ Bridge Console/);
  assert.match(html, /data-prism/);
  assert.equal(/<link[^>]+href=["']https?:/i.test(html), false);
  assert.equal(/@import\s+url\(["']?https?:/i.test(html), false);
});

test('MCP server exposes qq_open_console entrypoints and app-only config tools without leaking secrets', async () => {
  const toolsRes = await handleRequest({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/list',
    params: {},
  });
  const tools = toolsRes.result.tools;
  const openConsole = tools.find((t) => t.name === 'qq_open_console');
  assert.ok(openConsole);
  assert.equal(openConsole._meta.ui.resourceUri, 'ui://qq-bridge/console.html');
  const entryTypes = openConsole._meta['com.google.antigravity/ui'].entrypoints.map(
    (e) => e.type
  );
  assert.deepEqual(entryTypes, ['aux_pane', 'global']);

  const saveTool = tools.find((t) => t.name === 'qq_app_save_config');
  assert.deepEqual(saveTool._meta.ui.visibility, ['app']);
  const checkUpdateTool = tools.find((t) => t.name === 'qq_app_check_update');
  assert.deepEqual(checkUpdateTool._meta.ui.visibility, ['app']);

  // Use isolated temp config & data dir
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-mcp-app-test-'));
  const prevCfg = process.env.QQ_BRIDGE_CONFIG;
  const prevData = process.env.QQ_BRIDGE_DATA_DIR;
  process.env.QQ_BRIDGE_CONFIG = path.join(tmpDir, 'config.json');
  process.env.QQ_BRIDGE_DATA_DIR = tmpDir;

  try {
    const saveRes = await handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'qq_app_save_config',
        arguments: {
          appId: '102030405',
          clientSecret: 'SUPER_SECRET_KEY_XYZ',
          mode: 'webhook',
          allowedOpenIds: ['OPENID_A'],
        },
      },
    });
    assert.equal(saveRes.result.isError, undefined);
    assert.equal(saveRes.result.structuredContent.config.appId, '102030405');
    assert.equal(saveRes.result.structuredContent.config.hasSecret, true);
    assert.equal(typeof saveRes.result.structuredContent.obsidianPrism?.installed, 'boolean');
    assert.equal(typeof saveRes.result.structuredContent.obsidianPrism?.palette, 'string');
    assert.equal(typeof saveRes.result.structuredContent.version, 'string');
    assert.match(saveRes.result.structuredContent.changelog, /更新日志/);
    // Secret must never be returned in structuredContent or content
    assert.equal(
      JSON.stringify(saveRes.result).includes('SUPER_SECRET_KEY_XYZ'),
      false
    );

    // Updating another field with blank clientSecret must preserve the saved secret
    await handleRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'qq_app_save_config',
        arguments: {
          clientSecret: '',
          defaultModel: 'pro',
        },
      },
    });
    const savedOnDisk = JSON.parse(
      fs.readFileSync(process.env.QQ_BRIDGE_CONFIG, 'utf8')
    );
    assert.equal(savedOnDisk.qq.clientSecret, 'SUPER_SECRET_KEY_XYZ');
    assert.equal(savedOnDisk.antigravity.defaultModel, 'pro');

    // Test Ed25519 validation signing tool
    const signRes = await handleRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'qq_app_test_webhook_sign',
        arguments: { plainToken: 'abc', eventTs: '1725442341' },
      },
    });
    assert.equal(signRes.result.structuredContent.ok, true);
    assert.match(signRes.result.structuredContent.signature, /^[0-9a-f]{128}$/);

    // Test QR pairing session creation tool
    const pairRes = await handleRequest({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'qq_app_start_pairing',
        arguments: {},
      },
    });
    assert.match(pairRes.result.structuredContent.pairing.code, /^[0-9A-F]{6}$/);

    // Test inline directory listing tool (qq_app_list_dirs)
    fs.mkdirSync(path.join(tmpDir, 'alpha-project'));
    fs.mkdirSync(path.join(tmpDir, 'beta-project'));
    const dirRes = await handleRequest({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'qq_app_list_dirs',
        arguments: { dirPath: tmpDir },
      },
    });
    assert.equal(dirRes.result.structuredContent.ok, true);
    const names = dirRes.result.structuredContent.entries.map((e) => e.name);
    assert.deepEqual(names, ['alpha-project', 'beta-project']);
  } finally {
    if (prevCfg === undefined) delete process.env.QQ_BRIDGE_CONFIG;
    else process.env.QQ_BRIDGE_CONFIG = prevCfg;
    if (prevData === undefined) delete process.env.QQ_BRIDGE_DATA_DIR;
    else process.env.QQ_BRIDGE_DATA_DIR = prevData;
  }
});
