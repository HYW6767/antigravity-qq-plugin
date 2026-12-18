import { DEFAULT_MODELS } from './config.mjs';

const MODEL_FAMILY_MAP = {
  gemini: 'gemini',
  g: 'gemini',
  双子座: 'gemini',
  双子: 'gemini',
  杰米尼: 'gemini',
  claude: 'claude',
  克劳德: 'claude',
  gpt: 'gpt',
  deepseek: 'deepseek',
  深度求索: 'deepseek',
  o1: 'o1',
  o3: 'o3',
  o4: 'o4',
};

const KNOWN_FAMILIES = new Set(['gemini', 'claude', 'gpt', 'deepseek', 'o1', 'o3', 'o4']);

const ELEMENT_CODENAME_MAP = {
  氢: 'hydrogen',
  氦: 'helium',
  碳: 'carbon',
  氖: 'neon',
};

const ELEMENT_CODENAMES = new Set(Object.values(ELEMENT_CODENAME_MAP));

const ELEMENT_SYMBOL_MAP = {
  h: 'hydrogen',
  he: 'helium',
  c: 'carbon',
  ne: 'neon',
};

const TIER_VALUES = new Set([
  'xhigh',
  'high',
  'medium',
  'low',
  'minimal',
  'thinking',
  'flash',
  'pro',
  'lite',
  'ultra',
]);

const TIER_MAP = {
  超高: 'xhigh',
  极高: 'xhigh',
  超深: 'xhigh',
  xhigh: 'xhigh',
  高: 'high',
  hi: 'high',
  high: 'high',
  中: 'medium',
  中等: 'medium',
  med: 'medium',
  mid: 'medium',
  medium: 'medium',
  低: 'low',
  lo: 'low',
  low: 'low',
  极低: 'minimal',
  最小: 'minimal',
  min: 'minimal',
  minimal: 'minimal',
  闪电: 'flash',
  flash: 'flash',
  pro: 'pro',
  专业: 'pro',
  lite: 'lite',
  轻量: 'lite',
  极速: 'lite',
  ultra: 'ultra',
  思考: 'thinking',
  thinking: 'thinking',
  sonnet: 'sonnet',
  opus: 'opus',
  haiku: 'haiku',
};

const TYPO_VOCABULARY = [
  'gemini',
  'claude',
  'deepseek',
  'hydrogen',
  'carbon',
  'neon',
  'helium',
  'xhigh',
  'high',
  'medium',
  'low',
  'minimal',
  'flash',
  'pro',
  'lite',
  'ultra',
  'thinking',
  'sonnet',
  'opus',
  'haiku',
];

function toHalfWidth(str) {
  return String(str ?? '').replace(/[\uFF01-\uFF5E]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
  );
}

function normalizeModelText(value) {
  return toHalfWidth(value)
    .toLowerCase()
    .replace(/[\s_\-./()（）[\]【】·:]+/g, ' ')
    .trim();
}

function compactModelText(value) {
  return normalizeModelText(value).replace(/\s+/g, '');
}

function levenshteinDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = new Array(b.length + 1);
  const curr = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j];
  }
  return prev[b.length];
}

function isSubsequence(needle, haystack) {
  if (!needle || needle.length > haystack.length) return false;
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j += 1) {
    if (haystack[j] === needle[i]) i += 1;
  }
  return i === needle.length;
}

function correctAsciiVocabularyTypo(token) {
  if (!/^[a-z]{4,}$/.test(token)) return token;
  if (TYPO_VOCABULARY.includes(token)) return token;

  const maxDist = token.length >= 6 ? 2 : 1;
  let bestWord = token;
  let bestDist = Infinity;

  for (const word of TYPO_VOCABULARY) {
    if (Math.abs(word.length - token.length) > maxDist) continue;
    const dist = levenshteinDistance(token, word);
    if (dist <= maxDist && dist < bestDist) {
      bestDist = dist;
      bestWord = word;
    }
  }
  return bestWord;
}

const CJK_KEYWORD_ENTRIES = [
  ...Object.entries(MODEL_FAMILY_MAP),
  ...Object.entries(ELEMENT_CODENAME_MAP),
  ...Object.entries(TIER_MAP),
]
  .filter(([k]) => /[\u4e00-\u9fff]/.test(k))
  .sort((a, b) => b[0].length - a[0].length);

function splitAndTranslateCjkToken(token) {
  if (!/[\u4e00-\u9fff]/.test(token)) return [token];
  if (MODEL_FAMILY_MAP[token]) return [MODEL_FAMILY_MAP[token]];
  if (ELEMENT_CODENAME_MAP[token]) return [ELEMENT_CODENAME_MAP[token]];
  if (TIER_MAP[token]) return [TIER_MAP[token]];

  const out = [];
  let rest = token;
  while (rest.length > 0) {
    let matched = false;
    for (const [k, v] of CJK_KEYWORD_ENTRIES) {
      if (rest.startsWith(k)) {
        out.push(v);
        rest = rest.slice(k.length);
        matched = true;
        break;
      }
    }
    if (!matched) {
      out.push(rest[0]);
      rest = rest.slice(1);
    }
  }
  return out;
}

function tokenizeStructuredQuery(raw) {
  let text = toHalfWidth(raw).trim().toLowerCase();
  if (!text) return [];

  // Separate CJK / ASCII boundaries (e.g. "gemini4氢high" -> "gemini4 氢 high")
  text = text
    .replace(/([\u4e00-\u9fff])([a-z0-9])/g, '$1 $2')
    .replace(/([a-z0-9])([\u4e00-\u9fff])/g, '$1 $2');

  // Split glued family+version (e.g. "gemini4" -> "gemini 4", "g4" -> "g 4", "gemini3.8" -> "gemini 3.8")
  text = text.replace(/\b(gemini|claude|deepseek|gpt|g)(\d+(?:\.\d+)?)\b/g, '$1 $2');

  // Split separators while preserving version decimals like 3.8 / 4.5
  text = text.replace(/[\s_\-()（）[\]【】·:]+/g, ' ').trim();
  if (!text) return [];

  const expanded = [];
  for (const rawTok of text.split(' ').filter(Boolean)) {
    for (const tok of splitAndTranslateCjkToken(rawTok)) {
      const canBeElementPosition =
        expanded.length === 0 ||
        ((expanded.length === 1 || expanded.length === 2) && expanded[0] === 'gemini');
      if (expanded.length === 0 && MODEL_FAMILY_MAP[tok] && !ELEMENT_SYMBOL_MAP[tok]) {
        expanded.push(MODEL_FAMILY_MAP[tok]);
      } else if (ELEMENT_CODENAME_MAP[tok]) {
        expanded.push(ELEMENT_CODENAME_MAP[tok]);
      } else if (canBeElementPosition && ELEMENT_SYMBOL_MAP[tok]) {
        expanded.push(ELEMENT_SYMBOL_MAP[tok]);
      } else if (expanded.length === 0 && MODEL_FAMILY_MAP[tok]) {
        expanded.push(MODEL_FAMILY_MAP[tok]);
      } else if (TIER_MAP[tok]) {
        expanded.push(TIER_MAP[tok]);
      } else {
        expanded.push(correctAsciiVocabularyTypo(tok));
      }
    }
  }
  return expanded;
}

function isExplicitCustomModelId(raw) {
  const trimmed = toHalfWidth(raw).trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (!/^[a-z0-9\u4e00-\u9fff][a-z0-9\u4e00-\u9fff._:/-]{2,}$/i.test(trimmed)) {
    return false;
  }
  return /[-/.]/.test(trimmed);
}

function normalizeExplicitModelId(raw) {
  const trimmed = toHalfWidth(raw).trim().toLowerCase();
  if (trimmed.includes('/')) {
    return trimmed
      .split('/')
      .filter(Boolean)
      .map((seg) => tokenizeStructuredQuery(seg).join('-'))
      .filter(Boolean)
      .join('/');
  }
  const tokens = tokenizeStructuredQuery(trimmed);
  return tokens.length > 0 ? tokens.join('-') : trimmed;
}

function scoreModelCandidate(queryNorm, queryCompact, queryTokens, model) {
  const idNorm = normalizeModelText(model.id);
  const idCompact = compactModelText(model.id);
  const nameNorm = normalizeModelText(model.name);
  const nameCompact = compactModelText(model.name);
  const aliases = Array.isArray(model.aliases) ? model.aliases : [];
  const aliasNorms = aliases.map((a) => normalizeModelText(a)).filter(Boolean);
  const aliasCompacts = aliases.map((a) => compactModelText(a)).filter(Boolean);

  const allNorms = [idNorm, nameNorm, ...aliasNorms].filter(Boolean);
  const combinedNorm = allNorms.join(' ');

  // Tier 1: Exact match (case-insensitive & separator-normalized)
  if (
    idNorm === queryNorm ||
    idCompact === queryCompact ||
    nameNorm === queryNorm ||
    aliasNorms.includes(queryNorm) ||
    aliasCompacts.includes(queryCompact)
  ) {
    return { score: 1000, fuzzy: false };
  }

  let best = 0;

  // Tier 2: Prefix match (prefer tighter length match so "fl" prefers "flash" over "flash_lite")
  for (const cand of [idCompact, ...aliasCompacts, nameCompact]) {
    if (cand && queryCompact && cand.startsWith(queryCompact)) {
      const tightness = Math.round((queryCompact.length / cand.length) * 150);
      best = Math.max(best, 800 + tightness);
    }
  }

  // Tier 3: Multi-token AND match (e.g. "flash lite", "深度 推理")
  if (queryTokens.length > 1 && queryTokens.every((t) => combinedNorm.includes(t))) {
    best = Math.max(best, 720);
  }

  // Tier 4: Substring match on id, aliases, or name
  for (const cand of [idNorm, ...aliasNorms, nameNorm]) {
    if (cand && queryNorm && cand.includes(queryNorm)) {
      const tightness = Math.round((queryNorm.length / cand.length) * 60);
      best = Math.max(best, 560 + tightness);
    }
  }

  // Tier 5: Subsequence match on compact ASCII/alphanumeric terms (e.g. "flite" -> "flashlite")
  if (queryCompact.length >= 2) {
    for (const cand of [idCompact, ...aliasCompacts, nameCompact]) {
      if (cand && isSubsequence(queryCompact, cand)) {
        const ratio = queryCompact.length / cand.length;
        if (ratio >= 0.4) {
          best = Math.max(best, 420 + Math.round(ratio * 60));
        }
      }
    }
  }

  // Tier 6: Typo tolerance via Levenshtein edit distance (ASCII/alphanumeric >= 3 chars)
  if (/^[a-z0-9]{3,}$/.test(queryCompact)) {
    const maxDist = queryCompact.length >= 6 ? 2 : 1;
    for (const cand of [idCompact, ...aliasCompacts]) {
      if (!/^[a-z0-9]+$/.test(cand)) continue;
      const dist = levenshteinDistance(queryCompact, cand);
      if (dist <= maxDist) {
        best = Math.max(best, 340 - dist * 40);
      }
    }
  }

  return { score: best, fuzzy: best > 0 };
}

const DEFAULT_GEMINI4_TIER = 'medium';

function canonicalizeGeminiElementId(modelId) {
  let id = String(modelId || '');
  // Helium has no "-4-" segment: gemini-4-helium[-tier] / gemini-helium[-tier] -> gemini-helium[-tier]
  id = id.replace(/^gemini-(?:4-)?helium(?=-|$)/, 'gemini-helium');
  // Other Gemini 4 elements require "-4-": gemini-hydrogen -> gemini-4-hydrogen
  id = id.replace(/^gemini-(hydrogen|carbon|neon)(?=-|$)/, 'gemini-4-$1');
  if (/^gemini-4-(hydrogen|carbon|neon)$/.test(id) || id === 'gemini-helium') {
    return `${id}-${DEFAULT_GEMINI4_TIER}`;
  }
  return id;
}

export function resolveModelQuery(query, models = DEFAULT_MODELS) {
  const raw = String(query || '').trim();
  const queryNorm = normalizeModelText(raw);
  const queryCompact = compactModelText(raw);
  const queryTokens = queryNorm ? queryNorm.split(' ').filter(Boolean) : [];

  if (!queryNorm) {
    return { status: 'empty' };
  }

  const scored = models
    .map((model) => ({
      model,
      ...scoreModelCandidate(queryNorm, queryCompact, queryTokens, model),
    }))
    .sort((a, b) => b.score - a.score);

  // 1. Exact preset match always wins (case-insensitive, e.g. "FLASH", "flash-lite" -> flash_lite)
  if (scored.length > 0 && scored[0].score >= 1000) {
    return { status: 'matched', model: scored[0].model, fuzzy: false };
  }

  // 2. Explicit custom model ID OR structured natural-language model expression
  //    e.g. "Gemini4 氢 high" -> "gemini-4-hydrogen-high", "碳" -> "gemini-4-carbon-medium"
  const structuredTokens = tokenizeStructuredQuery(raw);
  const isStructuredFamilyExpr =
    structuredTokens.length >= 2 && KNOWN_FAMILIES.has(structuredTokens[0]);
  const isStandaloneElementExpr =
    structuredTokens.length >= 1 &&
    ELEMENT_CODENAMES.has(structuredTokens[0]) &&
    structuredTokens.slice(1).every((t) => TIER_VALUES.has(t));

  if (isExplicitCustomModelId(raw) || isStructuredFamilyExpr || isStandaloneElementExpr) {
    const rawCanonicalId = isExplicitCustomModelId(raw)
      ? normalizeExplicitModelId(raw)
      : isStandaloneElementExpr
        ? `gemini-4-${structuredTokens.join('-')}`
        : structuredTokens.join('-');
    const canonicalId = canonicalizeGeminiElementId(rawCanonicalId);
    const canonicalLower = canonicalId.toLowerCase();
    const matchedPreset = models.find((m) => m.id.toLowerCase() === canonicalLower);
    if (matchedPreset) {
      return { status: 'matched', model: matchedPreset, fuzzy: true };
    }
    return {
      status: 'custom',
      modelId: canonicalId,
      fuzzy: canonicalId !== raw,
    };
  }

  // 3. Fuzzy preset match
  const candidates = scored.filter((item) => item.score > 0);
  if (candidates.length === 0) {
    return { status: 'not_found' };
  }

  if (candidates.length > 1 && candidates[0].score - candidates[1].score < 12) {
    return {
      status: 'ambiguous',
      candidates: candidates.slice(0, 5).map((c) => c.model),
    };
  }

  return { status: 'matched', model: candidates[0].model, fuzzy: true };
}
