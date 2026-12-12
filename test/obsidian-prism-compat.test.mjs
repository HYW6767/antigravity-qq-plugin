import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  detectObsidianPrism,
  sanitizeFontFamilyList,
  sanitizeFontStack,
} from '../src/obsidian-prism-compat.mjs';

test('detectObsidianPrism returns inactive defaults when plugin directory is missing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-missing-'));
  const res = detectObsidianPrism({ geminiConfigDir: tmpDir });
  assert.equal(res.installed, false);
  assert.equal(res.active, false);
  assert.equal(res.palette, 'host');
  assert.equal(res.themeOverride, 'auto');
  assert.equal(res.cornerStyle, 'balanced');
});

test('detectObsidianPrism reads palette, claude alias, accentTone, cornerStyle, and batterySaver', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-active-'));
  const pluginDir = path.join(tmpDir, 'plugins', 'obsidian-prism');
  fs.mkdirSync(pluginDir, { recursive: true });

  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({ plugins: { 'obsidian-prism': { enabled: true } } }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'obsidian-prism', version: '1.0.9' }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(pluginDir, 'config.json'),
    '\uFEFF' +
      JSON.stringify({
        palette: 'claude',
        themeOverride: 'light',
        lightPreset: 'alabaster',
        accentTone: 'iris',
        cornerStyle: 'soft',
        motionLevel: 'ultra',
        ambientIntensity: '35',
        uiFont: 'inter',
        uiFontSize: '14px',
        codeFont: 'jetbrains',
        codeLigatures: true,
        batterySaver: 'on',
      }),
    'utf8'
  );

  const res = detectObsidianPrism({ geminiConfigDir: tmpDir });
  assert.equal(res.installed, true);
  assert.equal(res.active, true);
  assert.equal(res.version, '1.0.9');
  assert.equal(res.palette, 'warm');
  assert.equal(res.themeOverride, 'light');
  assert.equal(res.lightPreset, 'alabaster');
  assert.equal(res.accentTone, 'iris');
  assert.equal(res.cornerStyle, 'soft');
  assert.equal(res.motionLevel, 'ultra');
  assert.equal(res.ambientIntensity, '35');
  assert.equal(res.uiFont, 'inter');
  assert.match(res.uiFontStack, /Inter/);
  assert.equal(res.uiFontSize, '14px');
  assert.equal(res.codeFont, 'jetbrains');
  assert.match(res.codeFontStack, /JetBrains Mono/);
  assert.equal(res.codeLigatures, true);
  assert.equal(res.batterySaver, true);
});

test('detectObsidianPrism marks active=false when disabled in global config', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-disabled-'));
  const pluginDir = path.join(tmpDir, 'plugins', 'obsidian-prism');
  fs.mkdirSync(pluginDir, { recursive: true });

  fs.writeFileSync(
    path.join(tmpDir, 'config.json'),
    JSON.stringify({ plugins: { 'obsidian-prism': { enabled: false } } }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'obsidian-prism', version: '1.0.9' }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(pluginDir, 'config.json'),
    JSON.stringify({ palette: 'obsidian', accentTone: 'cobalt' }),
    'utf8'
  );

  const res = detectObsidianPrism({ geminiConfigDir: tmpDir });
  assert.equal(res.installed, true);
  assert.equal(res.active, false);
  assert.equal(res.palette, 'obsidian');
});

test('sanitizeFontFamilyList rejects CSS injection attempts and preserves valid CJK/Latin names', () => {
  const bad = sanitizeFontFamilyList('Arial; body{color:red}, url(https://evil.test), javascript:alert(1)');
  assert.deepEqual(bad.families, []);
  assert.equal(bad.hadRejected, true);

  const good = sanitizeFontFamilyList('"Maple Mono NF CN", \'PingFang SC\', Inter, inherit');
  assert.deepEqual(good.families, ['Maple Mono NF CN', 'PingFang SC', 'Inter']);
  assert.equal(good.hadRejected, true);

  const stack = sanitizeFontStack('LXGW WenKai, Inter', 'ui');
  assert.match(stack, /"LXGW WenKai", "Inter"/);
});
