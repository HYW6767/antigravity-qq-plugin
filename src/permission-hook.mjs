import path from 'node:path';
import { loadConfig } from './config.mjs';
import { StateStore } from './state-store.mjs';

const ALWAYS_ALLOW_TOOLS = new Set([
  'qq_reply_message',
  'qq_send_file',
  'qq_get_status',
  'update_focus',
  'update_steps',
]);

const READONLY_SAFE_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'find_by_name',
  'grep_search',
  'search_web',
  'read_url_content',
  'list_resources',
  'read_resource',
  'update_focus',
  'update_steps',
  'qq_reply_message',
  'qq_send_file',
  'qq_get_status',
]);

const MUTATING_OR_COMMAND_TOOLS = new Set([
  'run_command',
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'delete_file',
  'manage_task',
]);

function normalizeToolName(toolCall = {}) {
  const raw = String(toolCall?.name || '').trim();
  const mcpInner = String(toolCall?.args?.ToolName || '')
    .replace(/^"+|"+$/g, '')
    .trim();
  const candidate = raw === 'call_mcp_tool' && mcpInner ? mcpInner : raw;
  // Strip MCP server prefix if present (e.g. mcp_qq-bridge_qq-bridge-mcp_qq_reply_message)
  if (candidate.endsWith('qq_reply_message')) return 'qq_reply_message';
  if (candidate.endsWith('qq_send_file')) return 'qq_send_file';
  if (candidate.endsWith('qq_get_status')) return 'qq_get_status';
  return candidate;
}

export async function evaluatePreToolUse(hookInput, { fetchImpl = fetch } = {}) {
  const conversationId = hookInput?.conversationId || '';
  const toolCall = hookInput?.toolCall || {};
  const toolName = normalizeToolName(toolCall);

  if (!conversationId || !toolName) {
    return { decision: 'allow' };
  }

  const { config, dataDir } = loadConfig();
  const store = new StateStore(path.join(dataDir, 'state.json'));

  // Find if this conversation belongs to a QQ Bridge session
  const sessions = store.listSessions();
  const matchedEntry = Object.entries(sessions).find(
    ([, s]) => s && s.conversationId === conversationId
  );

  // Not a QQ Bridge conversation -> explicitly allow (PreToolUse requires a valid decision;
  // Antigravity's own sandbox & host-execution policies still apply normally).
  if (!matchedEntry) {
    return { decision: 'allow' };
  }

  const [, session] = matchedEntry;
  const preset = session.lockedPermissionPreset || config.permissions?.preset || 'turbo';

  // Never block QQ Bridge's own reply/status tools
  if (ALWAYS_ALLOW_TOOLS.has(toolName)) {
    return {
      decision: 'allow',
      reason: 'QQ Bridge 内置通信工具自动放行',
    };
  }

  // 1. Turbo (极速): auto-approve tool calls without blocking on desktop prompts
  if (preset === 'turbo') {
    return {
      decision: 'allow',
      reason: 'QQ Bridge 极速模式自动放行',
    };
  }

  // 2. Readonly (只读安全): allow read tools, deny mutating/command tools
  if (preset === 'readonly') {
    if (READONLY_SAFE_TOOLS.has(toolName)) {
      return {
        decision: 'allow',
        reason: 'QQ Bridge 只读安全模式放行读取操作',
      };
    }
    return {
      decision: 'deny',
      reason: `QQ Bridge 只读安全模式禁止执行 ${toolName}`,
    };
  }

  // 3. Auto (智能自动): allow read-only tools automatically; push approval to QQ for commands/writes
  if (preset === 'auto' && READONLY_SAFE_TOOLS.has(toolName)) {
    return {
      decision: 'allow',
      reason: 'QQ Bridge 智能自动模式放行只读操作',
    };
  }

  // 4. Ask (询问确认) or Auto on mutating/command tools:
  //    Push confirmation prompt to the user's phone on QQ and wait for their reply!
  const needsMobileApproval =
    preset === 'ask' || MUTATING_OR_COMMAND_TOOLS.has(toolName) || !READONLY_SAFE_TOOLS.has(toolName);

  if (needsMobileApproval) {
    const ipcBase = `http://${config.ipc.host}:${config.ipc.port}`;
    try {
      const res = await fetchImpl(`${ipcBase}/ipc/approval-request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId,
          toolCall: {
            id: toolCall.id || '',
            name: toolCall.name || toolName,
            args: toolCall.args || {},
          },
          cwd: hookInput.cwd || '',
        }),
        signal: AbortSignal.timeout(165_000),
      });

      if (res.ok) {
        const data = await res.json();
        if (['allow', 'deny', 'ask', 'force_ask'].includes(data?.decision)) {
          return {
            decision: data.decision,
            ...(data.reason ? { reason: String(data.reason) } : {}),
          };
        }
      }
    } catch {
      // If sidecar IPC is unreachable or timed out, fall back safely to desktop ask
    }

    return {
      decision: 'ask',
      reason: 'QQ 手机端确认未响应，回退至电脑端确认',
    };
  }

  return { decision: 'allow' };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isMain) {
  readStdin()
    .then(async (raw) => {
      if (!raw.trim()) {
        process.stdout.write('{"decision":"allow"}\n');
        return;
      }
      const input = JSON.parse(raw);
      const output = await evaluatePreToolUse(input);
      process.stdout.write(`${JSON.stringify(output)}\n`);
    })
    .catch(() => {
      // Fail open with explicit allow on unexpected hook parsing error
      process.stdout.write('{"decision":"allow"}\n');
    });
}
