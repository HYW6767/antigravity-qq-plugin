import fs from 'node:fs';
import path from 'node:path';

export const REPO_OWNER = 'HYW6767';
export const REPO_NAME = 'antigravity-qq-plugin';
export const REPO_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}`;

/**
 * Parse a semver string like "v1.2.3" into numeric [major, minor, patch].
 */
function parseSemver(version) {
  const cleaned = String(version || '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0];
  const parts = cleaned.split('.').map((n) => Number.parseInt(n, 10));
  return [
    Number.isFinite(parts[0]) ? parts[0] : 0,
    Number.isFinite(parts[1]) ? parts[1] : 0,
    Number.isFinite(parts[2]) ? parts[2] : 0,
  ];
}

/**
 * Compare two semver strings: returns -1 if a < b, 0 if equal, 1 if a > b.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

export function readLocalVersion(pluginRoot) {
  const pluginManifest = readJsonSafe(path.join(pluginRoot, 'plugin.json'));
  if (typeof pluginManifest?.version === 'string' && pluginManifest.version.trim()) {
    return {
      version: pluginManifest.version.trim(),
      displayName: pluginManifest.displayName || 'QQ Bridge',
    };
  }
  const pkg = readJsonSafe(path.join(pluginRoot, 'package.json'));
  if (typeof pkg?.version === 'string' && pkg.version.trim()) {
    return {
      version: pkg.version.trim(),
      displayName: 'QQ Bridge',
    };
  }
  return { version: '0.0.0', displayName: 'QQ Bridge' };
}

export function readLocalChangelog(pluginRoot, maxChars = 12000) {
  const changelogPath = path.join(pluginRoot, 'CHANGELOG.md');
  try {
    if (!fs.existsSync(changelogPath)) return '';
    const text = fs.readFileSync(changelogPath, 'utf8');
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars)}\n\n...（日志较长已截断）`;
  } catch {
    return '';
  }
}

/**
 * Check GitHub Releases (falling back to main branch plugin.json when no Release exists).
 */
export async function checkForUpdates({
  pluginRoot,
  fetchImpl = fetch,
  timeoutMs = 8000,
} = {}) {
  const checkedAt = new Date().toISOString();
  const { version: currentVersion } = readLocalVersion(pluginRoot);
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `antigravity-qq-bridge/${currentVersion}`,
  };
  const updateHint = 'git pull && powershell -ExecutionPolicy Bypass -File .\\scripts\\install-plugin.ps1';

  try {
    const releaseRes = await fetchImpl(
      `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`,
      { headers, signal: AbortSignal.timeout(timeoutMs) }
    );

    if (releaseRes.ok) {
      const rel = await releaseRes.json();
      const latestVersion = String(rel?.tag_name || rel?.name || '').replace(/^v/i, '').trim() || currentVersion;
      const hasUpdate = compareSemver(currentVersion, latestVersion) < 0;
      return {
        ok: true,
        checkedAt,
        source: 'release',
        currentVersion,
        latestVersion,
        hasUpdate,
        releaseUrl: rel?.html_url || `${REPO_URL}/releases/latest`,
        publishedAt: rel?.published_at || null,
        latestCommit: null,
        remoteChangelog: typeof rel?.body === 'string' ? rel.body.trim() : '',
        repoUrl: REPO_URL,
        updateHint,
      };
    }

    if (releaseRes.status !== 404) {
      throw new Error(`GitHub API HTTP ${releaseRes.status}`);
    }

    // Fallback when no GitHub Release is published yet: compare main branch plugin.json
    const rawPluginRes = await fetchImpl(
      `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main/plugin.json`,
      { signal: AbortSignal.timeout(timeoutMs) }
    );
    if (!rawPluginRes.ok) {
      throw new Error(`GitHub raw plugin.json HTTP ${rawPluginRes.status}`);
    }
    const remotePlugin = await rawPluginRes.json();
    const latestVersion = String(remotePlugin?.version || currentVersion).replace(/^v/i, '').trim();
    const hasUpdate = compareSemver(currentVersion, latestVersion) < 0;

    let latestCommit = null;
    try {
      const commitRes = await fetchImpl(
        `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/commits/main`,
        { headers, signal: AbortSignal.timeout(timeoutMs) }
      );
      if (commitRes.ok) {
        const commitData = await commitRes.json();
        latestCommit = {
          sha: String(commitData?.sha || '').slice(0, 7),
          message: String(commitData?.commit?.message || '').split('\n')[0],
          date: commitData?.commit?.committer?.date || null,
        };
      }
    } catch {
      // Optional commit metadata; non-fatal
    }

    let remoteChangelog = '';
    if (hasUpdate) {
      try {
        const clRes = await fetchImpl(
          `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main/CHANGELOG.md`,
          { signal: AbortSignal.timeout(timeoutMs) }
        );
        if (clRes.ok) {
          remoteChangelog = (await clRes.text()).slice(0, 8000).trim();
        }
      } catch {
        // Optional remote changelog; non-fatal
      }
    }

    return {
      ok: true,
      checkedAt,
      source: 'main',
      currentVersion,
      latestVersion,
      hasUpdate,
      releaseUrl: REPO_URL,
      publishedAt: latestCommit?.date || null,
      latestCommit,
      remoteChangelog,
      repoUrl: REPO_URL,
      updateHint,
    };
  } catch (err) {
    return {
      ok: false,
      checkedAt,
      currentVersion,
      repoUrl: REPO_URL,
      error: err?.message || String(err),
    };
  }
}
