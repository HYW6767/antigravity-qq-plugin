import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function resolveAgentApiInvocation(subArgs) {
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  if (exe) {
    const base = path.basename(exe).toLowerCase();
    if (base === 'language_server' || base === 'language_server.exe') {
      return { cmd: exe, args: ['agentapi', ...subArgs] };
    }
    return { cmd: exe, args: subArgs };
  }
  return { cmd: 'agentapi', args: subArgs };
}

function extractUuid(text) {
  const match = String(text ?? '').match(
    /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/
  );
  return match ? match[0] : null;
}

export class AntigravityClient {
  /**
   * @param {{
   *   lsAddress?: string,
   *   csrfToken?: string,
   *   appDataDir?: string,
   *   fetchImpl?: typeof fetch,
   *   execFileImpl?: typeof execFileAsync
   * }} [options]
   */
  constructor(options = {}) {
    this.lsAddress = options.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS || '';
    this.csrfToken = options.csrfToken || process.env.ANTIGRAVITY_CSRF_TOKEN || '';
    this.appDataDir =
      options.appDataDir ||
      process.env.ANTIGRAVITY_APP_DATA_DIR ||
      path.join(os.homedir(), '.gemini', 'antigravity');
    this.fetchImpl = options.fetchImpl || fetch;
    this.execFileImpl = options.execFileImpl || execFileAsync;
  }

  get hasLocalServer() {
    return Boolean(this.lsAddress && this.csrfToken);
  }

  async _callConversationService(method, body) {
    if (!this.hasLocalServer) {
      throw new Error(
        'ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is not set. Run inside an Antigravity sidecar or set these env vars.'
      );
    }
    const url = `http://${this.lsAddress}/product.v1.ConversationService/${method}`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': this.csrfToken,
      },
      body: JSON.stringify(body),
    });

    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    if (!res.ok) {
      throw new Error(
        `ConversationService/${method} failed (HTTP ${res.status}): ${JSON.stringify(json)}`
      );
    }
    return json;
  }

  /**
   * Create a new Antigravity conversation and submit the initial prompt.
   * Prefers ConversationService/CreateConversation, falls back to agentapi CLI.
   * When `profile` (permission preset) is specified and CLI is preferred/fallback,
   * passes `--profile=<profile>`.
   */
  async createConversation({
    prompt,
    model = 'flash',
    title,
    projectId,
    profile,
    tags = ['qq-bridge'],
  }) {
    if (this.hasLocalServer && !profile) {
      const payload = {
        model,
        tags,
      };
      if (prompt) payload.prompt = [{ text: prompt }];
      if (title) payload.title = title;
      if (projectId) payload.projectId = projectId;
      const data = await this._callConversationService('CreateConversation', payload);
      const id = data?.conversation?.id;
      if (id) {
        return { conversationId: id, conversation: data.conversation };
      }
    }

    if (this.hasLocalServer && profile) {
      // Try ConversationService with tags recording permission preset, or agentapi --profile
      const payload = {
        model,
        tags: [...new Set([...tags, `preset:${profile}`])],
      };
      if (prompt) payload.prompt = [{ text: prompt }];
      if (title) payload.title = title;
      if (projectId) payload.projectId = projectId;
      try {
        const data = await this._callConversationService('CreateConversation', payload);
        const id = data?.conversation?.id;
        if (id) {
          return { conversationId: id, conversation: data.conversation };
        }
      } catch {
        // Fallback to agentapi CLI with --profile
      }
    }

    const args = ['new-conversation'];
    if (model) args.push(`--model=${model}`);
    if (title) args.push(`--title=${title}`);
    if (profile) args.push(`--profile=${profile}`);
    args.push('--', prompt || ' ');

    const { cmd, args: fullArgs } = resolveAgentApiInvocation(args);
    const { stdout, stderr } = await this.execFileImpl(cmd, fullArgs, {
      timeout: 30_000,
    });
    const conversationId = extractUuid(stdout) || extractUuid(stderr);
    if (!conversationId) {
      throw new Error(
        `agentapi new-conversation did not return a conversation ID. stdout=${stdout} stderr=${stderr}`
      );
    }
    return { conversationId };
  }

  /**
   * Send a follow-up user message to an existing Antigravity conversation.
   */
  async sendUserMessage({ conversationId, content, model }) {
    const args = ['send-message', '--as-user'];
    if (model) args.push(`--model=${model}`);
    args.push('--', conversationId, content);

    const { cmd, args: fullArgs } = resolveAgentApiInvocation(args);
    await this.execFileImpl(cmd, fullArgs, { timeout: 30_000 });
    return { conversationId };
  }

  /**
   * List Antigravity conversations via ConversationService/ListConversations.
   */
  async listConversations({
    projectId,
    pageSize = 50,
    tags,
    includeArchived = false,
  } = {}) {
    if (!this.hasLocalServer) {
      return [];
    }
    const payload = { pageSize, includeArchived };
    if (projectId) payload.projectId = projectId;
    if (Array.isArray(tags) && tags.length > 0) payload.tags = tags;
    const data = await this._callConversationService('ListConversations', payload);
    return Array.isArray(data?.conversations) ? data.conversations : [];
  }

  /**
   * Attempt to cancel a running conversation if the local server supports it.
   */
  async cancelConversation(conversationId) {
    if (!this.hasLocalServer) {
      return { ok: false, reason: 'no_local_server' };
    }
    try {
      await this._callConversationService('CancelConversation', { conversationId });
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  }

  /**
   * Read conversation metadata and runState via ConversationService/GetConversation.
   */
  async getConversation(conversationId) {
    return this._callConversationService('GetConversation', { conversationId });
  }

  /**
   * Poll until the conversation reaches RUN_STATE_IDLE (or timeout / abort).
   */
  async waitUntilIdle(
    conversationId,
    { pollIntervalMs = 1500, maxWaitMs = 240_000, signal } = {}
  ) {
    if (!this.hasLocalServer) {
      return { timedOut: true, runState: 'UNKNOWN' };
    }

    const deadline = Date.now() + maxWaitMs;
    let sawRunning = false;
    let idleCount = 0;

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        return { timedOut: false, aborted: true, runState: 'RUN_STATE_CANCELLING' };
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      if (signal?.aborted) {
        return { timedOut: false, aborted: true, runState: 'RUN_STATE_CANCELLING' };
      }
      try {
        const conv = await this.getConversation(conversationId);
        const runState = conv?.state?.runState || 'RUN_STATE_IDLE';
        if (runState === 'RUN_STATE_RUNNING') {
          sawRunning = true;
          idleCount = 0;
        } else if (runState === 'RUN_STATE_IDLE') {
          idleCount += 1;
          // Once we saw it run and return to idle (or stayed idle for 2 consecutive polls)
          if (sawRunning || idleCount >= 2) {
            return { timedOut: false, runState };
          }
        }
      } catch {
        // Transient RPC error; keep polling until deadline
      }
    }
    return { timedOut: true, runState: 'RUN_STATE_RUNNING' };
  }

  /**
   * Read the latest assistant text reply after the last USER_INPUT step in transcript.jsonl.
   */
  readLatestAssistantReply(conversationId, minStepIndex = -1) {
    const transcriptPath = path.join(
      this.appDataDir,
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl'
    );
    if (!fs.existsSync(transcriptPath)) {
      return null;
    }

    const lines = fs
      .readFileSync(transcriptPath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean);

    let lastUserStep = minStepIndex;
    const records = [];
    for (const line of lines) {
      try {
        const rec = JSON.parse(line);
        records.push(rec);
        if (rec.type === 'USER_INPUT' && typeof rec.step_index === 'number') {
          lastUserStep = Math.max(lastUserStep, rec.step_index);
        }
      } catch {
        // Ignore malformed line
      }
    }

    // Collect the latest non-empty MODEL text content after lastUserStep
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i];
      const stepIndex = typeof rec.step_index === 'number' ? rec.step_index : -1;
      if (stepIndex <= lastUserStep) break;
      if (
        rec.source === 'MODEL' &&
        typeof rec.content === 'string' &&
        rec.content.trim().length > 0
      ) {
        return rec.content.trim();
      }
    }

    return null;
  }

  getLatestStepIndex(conversationId) {
    const transcriptPath = path.join(
      this.appDataDir,
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl'
    );
    if (!fs.existsSync(transcriptPath)) {
      return -1;
    }
    const lines = fs
      .readFileSync(transcriptPath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const rec = JSON.parse(lines[i]);
        if (typeof rec.step_index === 'number') {
          return rec.step_index;
        }
      } catch {
        // ignore
      }
    }
    return -1;
  }
}
