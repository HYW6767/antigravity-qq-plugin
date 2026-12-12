import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Return common quick-access directories that exist on this machine.
 */
export function getQuickFolders(currentPath = '') {
  const home = os.homedir();
  const candidates = [];

  const pushIfDir = (label, dirPath) => {
    if (!dirPath) return;
    const resolved = path.resolve(dirPath);
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        if (!candidates.some((c) => c.path.toLowerCase() === resolved.toLowerCase())) {
          candidates.push({ label, path: resolved });
        }
      }
    } catch {
      // ignore inaccessible
    }
  };

  if (currentPath) {
    pushIfDir('当前配置目录', currentPath);
    const parent = path.dirname(currentPath);
    if (parent && parent !== currentPath) {
      pushIfDir(`上级 (${path.basename(parent) || parent})`, parent);
    }
  }

  pushIfDir('桌面', path.join(home, 'Desktop'));
  pushIfDir('文档', path.join(home, 'Documents'));
  pushIfDir('用户主目录', home);

  // Detect common project roots on Windows drives
  if (process.platform === 'win32') {
    for (const drive of ['C', 'D', 'E', 'F', 'G']) {
      for (const sub of ['Projects', 'Workspace', 'Work', 'Code', 'Gemini', 'dev']) {
        pushIfDir(`${drive}:\\${sub}`, `${drive}:\\${sub}`);
      }
    }
  }

  return candidates.slice(0, 10);
}

/**
 * List available Windows drive roots (e.g. C:\, F:\) or '/' on POSIX.
 */
export function listRootDrives() {
  if (process.platform !== 'win32') {
    return [{ name: '/', path: '/' }];
  }
  const drives = [];
  for (let code = 65; code <= 90; code += 1) {
    const letter = String.fromCharCode(code);
    const root = `${letter}:\\`;
    try {
      if (fs.existsSync(root)) {
        drives.push({ name: `${letter}:`, path: root });
      }
    } catch {
      // ignore unmounted / permission denied
    }
  }
  return drives;
}

/**
 * List subdirectories of `dirPath` for the inline folder browser in the UI.
 */
export function listSubdirectories(dirPath = '') {
  const trimmed = String(dirPath || '').trim();
  if (!trimmed) {
    return {
      currentPath: '',
      parentPath: null,
      entries: listRootDrives(),
      isRootList: true,
    };
  }

  const resolved = path.resolve(trimmed);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`目录不存在：${resolved}`);
  }

  const dirents = fs.readdirSync(resolved, { withFileTypes: true });
  const entries = [];
  for (const d of dirents) {
    if (!d.isDirectory()) continue;
    // Hide dot-dirs and Windows system folders like $RECYCLE.BIN / System Volume Information
    if (d.name.startsWith('.') || d.name.startsWith('$') || d.name === 'System Volume Information') {
      continue;
    }
    entries.push({
      name: d.name,
      path: path.join(resolved, d.name),
    });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const parsed = path.parse(resolved);
  const atDriveRoot = resolved.toLowerCase() === parsed.root.toLowerCase();
  const parentPath = atDriveRoot ? '' : path.dirname(resolved);

  return {
    currentPath: resolved,
    parentPath,
    entries: entries.slice(0, 200),
    isRootList: false,
  };
}

/**
 * Open the native OS folder picker dialog and return the chosen path (or null if cancelled).
 */
export async function pickFolderNative(initialPath = '') {
  if (process.platform === 'win32') {
    const safeInitial = String(initialPath || '').replace(/'/g, "''");
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$dlg.Description = "选择 QQ 会话的默认工作文件夹"',
      '$dlg.ShowNewFolderButton = $true',
      `$init = '${safeInitial}'`,
      'if ($init -and (Test-Path -LiteralPath $init)) { $dlg.SelectedPath = $init }',
      '$res = $dlg.ShowDialog($owner)',
      '$owner.Dispose()',
      'if ($res -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.SelectedPath) }',
    ].join('; ');

    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', psScript],
      { timeout: 120_000, windowsHide: false }
    );
    const selected = String(stdout || '').trim();
    return selected || null;
  }

  if (process.platform === 'darwin') {
    const { stdout } = await execFileAsync(
      'osascript',
      ['-e', 'POSIX path of (choose folder with prompt "选择 QQ 会话的默认工作文件夹")'],
      { timeout: 120_000 }
    );
    const selected = String(stdout || '').trim();
    return selected || null;
  }

  throw new Error('当前操作系统暂不支持系统文件夹弹窗，请使用面板内目录浏览选择。');
}
