import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function resolveProjectsDir() {
  if (process.env.ANTIGRAVITY_PROJECTS_DIR) {
    return path.resolve(process.env.ANTIGRAVITY_PROJECTS_DIR);
  }
  return path.join(os.homedir(), '.gemini', 'config', 'projects');
}

/**
 * Convert a local filesystem path into Antigravity's canonical folderUri format.
 * Example: C:\Users\foo\qq-workspace -> file:///c%3A/Users/foo/qq-workspace
 */
export function pathToFolderUri(folderPath) {
  const resolved = path.resolve(folderPath).replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(resolved)) {
    const drive = resolved[0].toLowerCase();
    const rest = resolved
      .slice(2)
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `file:///${drive}%3A${rest}`;
  }
  const encoded = resolved
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `file://${encoded.startsWith('/') ? '' : '/'}${encoded}`;
}

export function folderUriToPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  if (!uri.startsWith('file://')) return uri;
  let stripped = uri.replace(/^file:\/\//i, '');
  stripped = decodeURIComponent(stripped);
  if (/^\/[A-Za-z]:\//.test(stripped)) {
    stripped = stripped.slice(1);
  }
  return path.normalize(stripped);
}

/**
 * Read all project descriptors from ~/.gemini/config/projects/*.json.
 */
export function listAntigravityProjects({ includeSidecars = false, projectsDir = resolveProjectsDir() } = {}) {
  if (!fs.existsSync(projectsDir)) return [];
  const files = fs.readdirSync(projectsDir).filter((f) => f.endsWith('.json'));
  const projects = [];
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(projectsDir, file), 'utf8'));
      const isSidecar = Boolean(data?.sidecar?.sidecarId);
      if (!includeSidecars && isSidecar) continue;
      const firstUri = data?.projectResources?.resources?.[0]?.folderUri || '';
      projects.push({
        id: data.id || path.basename(file, '.json'),
        name: data.name || path.basename(file, '.json'),
        folderUri: firstUri,
        folderPath: firstUri ? folderUriToPath(firstUri) : '',
        isSidecar,
      });
    } catch {
      // ignore malformed json
    }
  }
  return projects;
}

/**
 * Check whether a projectId refers to a hidden sidecar-internal project
 * (which does NOT appear in Antigravity's left sidebar).
 */
export function isHiddenSidecarProject(projectId, projectsDir = resolveProjectsDir()) {
  if (!projectId) return false;
  const filePath = path.join(projectsDir, `${projectId}.json`);
  if (!fs.existsSync(filePath)) return false;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Boolean(data?.sidecar?.sidecarId);
  } catch {
    return false;
  }
}

/**
 * Resolve human-readable project name by projectId.
 */
export function getProjectDisplayName(projectId, projectsDir = resolveProjectsDir()) {
  if (!projectId) return '默认工作区';
  if (projectId === 'outside-of-project') return '未归类对话';
  const filePath = path.join(projectsDir, `${projectId}.json`);
  if (fs.existsSync(filePath)) {
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (data?.name) return data.name;
    } catch {
      // ignore
    }
  }
  return projectId;
}

/**
 * Ensure a real Antigravity left-sidebar Project exists for `folderPath`.
 * - Creates the folder on disk if missing.
 * - Reuses an existing non-sidecar project pointing to the same folder if found.
 * - Otherwise registers a new ~/.gemini/config/projects/<uuid>.json so the
 *   project and all QQ conversations created in it appear in Antigravity's left sidebar.
 */
export function ensureProjectForFolder(folderPath, { projectsDir = resolveProjectsDir() } = {}) {
  if (!folderPath || !String(folderPath).trim()) {
    return null;
  }

  const resolved = path.resolve(String(folderPath).trim());
  try {
    fs.mkdirSync(resolved, { recursive: true });
  } catch {
    // Non-fatal if path cannot be created
  }

  const targetUri = pathToFolderUri(resolved);
  const normResolved = resolved.toLowerCase();

  const existing = listAntigravityProjects({ includeSidecars: false, projectsDir });
  const matched = existing.find(
    (p) =>
      (p.folderUri && p.folderUri.toLowerCase() === targetUri.toLowerCase()) ||
      (p.folderPath && path.resolve(p.folderPath).toLowerCase() === normResolved)
  );
  if (matched) {
    return matched;
  }

  const id = crypto.randomUUID();
  const name = path.basename(resolved) || 'qq-workspace';
  const projectRecord = {
    id,
    name,
    projectResources: {
      resources: [
        {
          folderUri: targetUri,
        },
      ],
    },
    permissionGrants: {
      v2Migrated: true,
    },
    settings: {},
    isWorkspaceOnly: false,
  };

  fs.mkdirSync(projectsDir, { recursive: true });
  const targetFile = path.join(projectsDir, `${id}.json`);
  const tmpFile = `${targetFile}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(projectRecord, null, 2), 'utf8');
  fs.renameSync(tmpFile, targetFile);

  return {
    id,
    name,
    folderUri: targetUri,
    folderPath: resolved,
    isSidecar: false,
    created: true,
  };
}
