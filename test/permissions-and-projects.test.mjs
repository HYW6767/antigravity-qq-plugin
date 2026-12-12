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
