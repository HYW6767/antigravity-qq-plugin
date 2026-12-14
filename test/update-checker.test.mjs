import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkForUpdates,
  compareSemver,
  readLocalChangelog,
  readLocalVersion,
} from '../src/update-checker.mjs';

test('compareSemver compares versions accurately', () => {
  assert.equal(compareSemver('1.0.0', '1.1.0'), -1);
  assert.equal(compareSemver('v1.1.0', '1.1.0'), 0);
  assert.equal(compareSemver('1.2.0', '1.1.9'), 1);
  assert.equal(compareSemver('2.0.0-beta.1', '1.9.9'), 1);
});

test('checkForUpdates detects newer GitHub release and returns release notes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-upd-rel-'));
  fs.writeFileSync(path.join(tmpDir, 'plugin.json'), JSON.stringify({ version: '1.0.0' }), 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'CHANGELOG.md'), '# 更新日志\n## v1.0.0\n- 初始版本', 'utf8');

  assert.equal(readLocalVersion(tmpDir).version, '1.0.0');
  assert.match(readLocalChangelog(tmpDir), /v1\.0\.0/);

  const res = await checkForUpdates({
    pluginRoot: tmpDir,
    fetchImpl: async (url) => {
      assert.match(url, /releases\/latest/);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v1.2.0',
          html_url: 'https://github.com/HYW6767/antigravity-qq-plugin/releases/tag/v1.2.0',
          published_at: '2026-12-15T00:00:00Z',
          body: '## v1.2.0\n- 新功能测试',
        }),
      };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.source, 'release');
  assert.equal(res.currentVersion, '1.0.0');
  assert.equal(res.latestVersion, '1.2.0');
  assert.equal(res.hasUpdate, true);
  assert.match(res.remoteChangelog, /新功能测试/);
});

test('checkForUpdates falls back to main branch plugin.json when releases/latest is 404', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-upd-main-'));
  fs.writeFileSync(path.join(tmpDir, 'plugin.json'), JSON.stringify({ version: '1.1.0' }), 'utf8');

  const res = await checkForUpdates({
    pluginRoot: tmpDir,
    fetchImpl: async (url) => {
      if (url.includes('releases/latest')) {
        return { ok: false, status: 404 };
      }
      if (url.includes('raw.githubusercontent.com') && url.endsWith('plugin.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ version: '1.1.0' }),
        };
      }
      if (url.includes('/commits/main')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sha: 'abcdef1234567',
            commit: {
              message: 'feat: add update checker',
              committer: { date: '2026-12-14T03:00:00Z' },
            },
          }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.source, 'main');
  assert.equal(res.hasUpdate, false);
  assert.equal(res.latestCommit.sha, 'abcdef1');
});

test('checkForUpdates handles network failures gracefully without throwing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-upd-err-'));
  fs.writeFileSync(path.join(tmpDir, 'plugin.json'), JSON.stringify({ version: '1.1.0' }), 'utf8');

  const res = await checkForUpdates({
    pluginRoot: tmpDir,
    fetchImpl: async () => {
      throw new Error('network unreachable');
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.currentVersion, '1.1.0');
  assert.match(res.error, /network unreachable/);
});
