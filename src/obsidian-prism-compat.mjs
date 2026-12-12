import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_UI_FALLBACK =
  "'Google Sans Flex', 'Google Sans', 'Google Sans Text', 'Inter', 'Segoe UI Variable', 'PingFang SC', 'Noto Sans SC', 'Microsoft YaHei UI', system-ui, -apple-system, BlinkMacSystemFont, sans-serif";
const DEFAULT_CODE_FALLBACK =
  "'Cascadia Code', 'JetBrains Mono', 'SF Mono', SFMono-Regular, Menlo, Monaco, Consolas, ui-monospace, monospace";

const UI_FONT_PRESETS = Object.freeze({
  default: '',
  'system-sans':
    "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI Variable', 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', 'Noto Sans CJK SC', sans-serif",
  'noto-sans':
    "'Noto Sans SC', 'Noto Sans TC', 'Noto Sans JP', 'Noto Sans KR', 'Noto Sans', 'PingFang SC', 'Microsoft YaHei UI', system-ui, sans-serif",
  inter:
    "'Inter', 'PingFang SC', 'Noto Sans SC', 'Microsoft YaHei UI', system-ui, -apple-system, sans-serif",
  harmony:
    "'HarmonyOS Sans SC', 'HarmonyOS Sans', 'MiSans', 'PingFang SC', 'Noto Sans SC', 'Microsoft YaHei UI', system-ui, sans-serif",
});

const CODE_FONT_PRESETS = Object.freeze({
  default: '',
  jetbrains: "'JetBrains Mono', 'Cascadia Code', 'Fira Code', Consolas, ui-monospace, monospace",
  cascadia: "'Cascadia Code', 'Cascadia Mono', 'Fira Code', Consolas, ui-monospace, monospace",
  sfmono: "'SF Mono', SFMono-Regular, Menlo, Monaco, Consolas, ui-monospace, monospace",
});

const MAX_CUSTOM_LEN = 160;
const MAX_FAMILY_ITEMS = 8;
const DANGEROUS_TOKEN_RE =
  /[;{}()\\<>`$\r\n\0\x01-\x1f\x7f]|url\s*\(|expression\s*\(|@import|@charset|@font-face|@media|@layer|javascript:|data:/i;
const SAFE_FAMILY_NAME_RE = /^[\p{L}\p{N} ._-]+$/u;
const RESERVED_CSS_KEYWORDS = new Set([
  'inherit',
  'initial',
  'unset',
  'revert',
  'revert-layer',
  'default',
  'none',
  'auto',
]);

/**
 * Sanitize a comma-separated CSS font-family string, rejecting injection tokens
 * and normalizing safe family names.
 */
export function sanitizeFontFamilyList(raw) {
  if (typeof raw !== 'string') return { families: [], hadRejected: false };
  const clipped = raw.slice(0, MAX_CUSTOM_LEN);
  if (!clipped.trim()) return { families: [], hadRejected: false };

  const segments = clipped.split(',');
  const families = [];
  const seen = new Set();
  let hadRejected = false;

  for (const seg of segments) {
    const trimmedRaw = seg.trim();
    if (!trimmedRaw) continue;

    if (DANGEROUS_TOKEN_RE.test(trimmedRaw)) {
      hadRejected = true;
      continue;
    }

    let unwrapped = trimmedRaw;
    while (
      unwrapped.length >= 2 &&
      ((unwrapped[0] === '"' && unwrapped[unwrapped.length - 1] === '"') ||
        (unwrapped[0] === "'" && unwrapped[unwrapped.length - 1] === "'"))
    ) {
      unwrapped = unwrapped.slice(1, -1).trim();
    }
    if (/['"]/.test(unwrapped)) {
      hadRejected = true;
      continue;
    }

    const collapsed = unwrapped.replace(/\s+/g, ' ').trim();
    if (!collapsed || collapsed.length > 64 || !SAFE_FAMILY_NAME_RE.test(collapsed)) {
      hadRejected = true;
      continue;
    }

    const lower = collapsed.toLowerCase();
    if (RESERVED_CSS_KEYWORDS.has(lower)) {
      hadRejected = true;
      continue;
    }
    if (seen.has(lower)) continue;
    seen.add(lower);
    families.push(collapsed);
    if (families.length >= MAX_FAMILY_ITEMS) break;
  }

  return { families, hadRejected };
}

/**
 * Build a safe CSS font-family stack from user-provided custom fonts.
 */
export function sanitizeFontStack(raw, kind = 'ui') {
  const { families } = sanitizeFontFamilyList(raw);
  if (families.length === 0) return '';
  const quoted = families.map((name) => JSON.stringify(name)).join(', ');
  const fallback = kind === 'code' ? DEFAULT_CODE_FALLBACK : DEFAULT_UI_FALLBACK;
  return `${quoted}, ${fallback}`;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function pickEnum(value, allowed, fallback) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim().toLowerCase();
  return allowed.includes(trimmed) ? trimmed : fallback;
}

/**
 * Detect local obsidian-prism installation, enabled status, and active visual preferences.
 * Returns normalized tokens for MCP App theme adaptation without throwing.
 */
export function detectObsidianPrism(options = {}) {
  const geminiConfigDir =
    options.geminiConfigDir ||
    process.env.GEMINI_CONFIG_DIR ||
    path.join(os.homedir(), '.gemini', 'config');
  const pluginDir =
    options.pluginDir ||
    process.env.OBSIDIAN_PRISM_DIR ||
    path.join(geminiConfigDir, 'plugins', 'obsidian-prism');
  const globalConfigPath =
    options.globalConfigPath || path.join(geminiConfigDir, 'config.json');

  const pluginManifest = readJsonSafe(path.join(pluginDir, 'plugin.json'));
  const installed = Boolean(pluginManifest);

  const globalConfig = readJsonSafe(globalConfigPath);
  const pluginEntry = globalConfig?.plugins?.['obsidian-prism'];
  const enabled = pluginEntry?.enabled !== false;
  const active = installed && enabled;

  const raw = (installed ? readJsonSafe(path.join(pluginDir, 'config.json')) : null) || {};

  const rawPalette = typeof raw.palette === 'string' ? raw.palette.trim().toLowerCase() : '';
  const mappedPalette = rawPalette === 'claude' ? 'warm' : rawPalette;
  const palette = pickEnum(
    mappedPalette,
    ['host', 'obsidian', 'warm'],
    installed ? 'obsidian' : 'host'
  );

  const themeOverride = pickEnum(raw.themeOverride, ['auto', 'dark', 'light'], 'auto');
  const lightPreset = pickEnum(raw.lightPreset, ['crystal', 'alabaster'], 'crystal');
  const accentTone = pickEnum(
    raw.accentTone,
    ['follow', 'cobalt', 'iris', 'amber', 'mono'],
    'follow'
  );
  const cornerStyle = pickEnum(raw.cornerStyle, ['sharp', 'balanced', 'soft'], 'balanced');
  const motionLevel = pickEnum(raw.motionLevel, ['off', 'subtle', 'standard', 'ultra'], 'standard');
  const ambientIntensity = pickEnum(
    raw.ambientIntensity !== undefined && raw.ambientIntensity !== null
      ? String(raw.ambientIntensity)
      : '',
    ['0', '35', '70', '100'],
    '100'
  );

  const rawUiFont =
    typeof raw.uiFont === 'string' && raw.uiFont.trim() && raw.uiFont.trim() !== 'default'
      ? raw.uiFont
      : raw.chatFont;
  const uiFont = pickEnum(
    rawUiFont,
    ['default', 'system-sans', 'noto-sans', 'inter', 'harmony', 'custom'],
    'default'
  );
  const uiFontStack =
    uiFont === 'custom'
      ? sanitizeFontStack(raw.uiFontCustom || raw.chatFontCustom || '', 'ui')
      : UI_FONT_PRESETS[uiFont] || '';

  const uiFontSize = pickEnum(raw.uiFontSize, ['default', '12px', '14px', '16px'], 'default');

  const codeFont = pickEnum(
    raw.codeFont,
    ['default', 'jetbrains', 'cascadia', 'sfmono', 'custom'],
    'default'
  );
  const codeFontStack =
    codeFont === 'custom'
      ? sanitizeFontStack(raw.codeFontCustom || '', 'code')
      : CODE_FONT_PRESETS[codeFont] || '';

  const codeLigatures = Boolean(raw.codeLigatures);
  const batterySaver = raw.batterySaver === 'on' || raw.batterySaver === true;
  const wallpaperEnabled = Boolean(raw.features?.wallpaper);

  return {
    installed,
    active,
    version: typeof pluginManifest?.version === 'string' ? pluginManifest.version : null,
    palette,
    themeOverride,
    lightPreset,
    accentTone,
    cornerStyle,
    motionLevel,
    ambientIntensity,
    uiFont,
    uiFontStack,
    uiFontSize,
    codeFont,
    codeFontStack,
    codeLigatures,
    batterySaver,
    wallpaperEnabled,
  };
}
