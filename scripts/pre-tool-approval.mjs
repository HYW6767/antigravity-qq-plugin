import { loadConfig } from '../src/config.mjs';

const VALID_DECISIONS = new Set([
  'allow',
  'auto_approve',
  'deny',
  'ask',
  'force_ask',
  'deny_unless_prior_grant',
]);

const INTERNAL_QQ_TOOLS = new Set([
  'mcp_qq-bridge_qq-bridge-mcp_qq_reply_message',
  'mcp_qq-bridge_qq-bridge-mcp_qq_send_file',
  'mcp_qq-bridge_qq-bridge-mcp_qq_get_status',
]);

function emitDecision(decision, reason) {
  const safeDecision = VALID_DECISIONS.has(decision) ? decision : 'deny';
  const payload = reason ? { decision: safeDecision, reason } : { decision: safeDecision };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function isToolMatched(toolName, configuredTools) {
  if (!toolName || INTERNAL_QQ_TOOLS.has(toolName)) return false;
  if (!Array.isArray(configuredTools) || configuredTools.length === 0) return false;
  return configuredTools.some((pattern) => {
    const p = String(pattern || '').trim();
    if (!p) return false;
    if (p === '*' || p === toolName) return true;
    if (p.startsWith('re:')) {
      try {
        return new RegExp(p.slice(3)).test(toolName);
      } catch {
        return false;
      }
    }
    return false;
  });
}

async function main() {
  let config;
  try {
    ({ config } = loadConfig());
  } catch {
    emitDecision('allow');
    return;
  }

  const approval = config?.approval || {};
  if (!approval.enabled) {
    emitDecision('allow');
    return;
  }

  const fallbackDecision = approval.onTimeout === 'ask' ? 'ask' : 'deny';

  let payload = {};
  try {
    const raw = (await readStdin()).trim();
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    emitDecision(fallbackDecision, 'QQ 远程审批钩子解析输入失败，已按安全策略处理。');
    return;
  }

  const toolName = String(payload?.toolCall?.name || payload?.toolName || '').trim();
  if (!isToolMatched(toolName, approval.tools)) {
    emitDecision('allow');
    return;
  }

  const timeoutSec = Math.min(
    280,
    Math.max(15, Number.isFinite(Number(approval.timeoutSec)) ? Number(approval.timeoutSec) : 120)
  );
  const ipcHost = config?.ipc?.host || '127.0.0.1';
  const ipcPort = Number(config?.ipc?.port) || 18766;
  const endpoint = `http://${ipcHost}:${ipcPort}/ipc/approval/request`;

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout((timeoutSec + 10) * 1000),
    });

    if (!res.ok) {
      emitDecision(
        fallbackDecision,
        `QQ Bridge Sidecar 返回 HTTP ${res.status}，已按超时策略处理。`
      );
      return;
    }

    const result = await res.json();
    const decision = String(result?.decision || '').trim();
    if (!VALID_DECISIONS.has(decision)) {
      emitDecision(fallbackDecision, 'QQ 远程审批返回了无效决策，已按安全策略处理。');
      return;
    }

    emitDecision(decision, result?.reason);
  } catch (err) {
    emitDecision(
      fallbackDecision,
      `无法连接 QQ Bridge Sidecar 或审批超时（${err?.message || 'unknown'}），已按安全策略处理。`
    );
  }
}

main().catch((err) => {
  // Always exit 0 so Antigravity honors the explicit JSON decision instead of failing open
  emitDecision('deny', `QQ 远程审批钩子异常：${err?.message || 'unknown'}`);
});
