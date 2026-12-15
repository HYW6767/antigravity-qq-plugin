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
   */
  async createConversation({
    prompt,
    model = 'flash',
    title,
    projectId,
    tags = ['qq-bridge'],
  }) {
    if (this.hasLocalServer) {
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

    const args = ['new-conversation'];
    if (model) args.push(`--model=${model}`);
    if (title) args.push(`--title=${title}`);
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
   * Resolve full content for a truncated compact transcript record.
   */
  _resolveFullTranscriptContent(fullTranscriptPath, rec) {
    const truncated =
      Array.isArray(rec.truncated_fields) && rec.truncated_fields.includes('content');
    if (truncated && fs.existsSync(fullTranscriptPath)) {
      try {
        const fullLines = fs
          .readFileSync(fullTranscriptPath, 'utf8')
          .split(/\r?\n/)
          .filter(Boolean);
        for (let j = fullLines.length - 1; j >= 0; j -= 1) {
          const fullRec = JSON.parse(fullLines[j]);
          if (
            fullRec.step_index === rec.step_index &&
            typeof fullRec.content === 'string' &&
            fullRec.content.trim().length > 0
          ) {
            return fullRec.content.trim();
          }
        }
      } catch {
        // Fallback to compact transcript content below
      }
    }
    return rec.content.trim();
  }

  /**
   * Read both the latest assistant reply (PLANNER_RESPONSE) and any unfinished
   * non-daemon background task IDs since the last USER_INPUT step.
   * Note: Antigravity keeps background GENERIC records marked status="RUNNING"
   * even after completion; completion is signalled by a SYSTEM_MESSAGE
   * containing `Task id "<id>" finished`.
   */
  readTranscriptProgress(conversationId, minStepIndex = -1) {
    const logsDir = path.join(
      this.appDataDir,
      'brain',
      conversationId,
      '.system_generated',
      'logs'
    );
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    const fullTranscriptPath = path.join(logsDir, 'transcript_full.jsonl');

    if (!fs.existsSync(transcriptPath)) {
      return {
        lastUserStep: minStepIndex,
        latestReply: null,
        pendingTaskIds: [],
        lastTaskFinishedStep: -1,
      };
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

    let latestReplyRec = null;
    const pendingTaskIds = new Set();
    let inDaemonOnlyBatch = false;
    let lastTaskFinishedStep = -1;

    for (const rec of records) {
      const stepIndex = typeof rec.step_index === 'number' ? rec.step_index : -1;
      if (stepIndex <= lastUserStep) continue;

      if (rec.source === 'MODEL' && rec.type === 'PLANNER_RESPONSE') {
        if (Array.isArray(rec.tool_calls)) {
          const runCmdCalls = rec.tool_calls.filter((tc) => tc?.name === 'run_command');
          inDaemonOnlyBatch =
            runCmdCalls.length > 0 &&
            runCmdCalls.every(
              (tc) => tc?.args?.IsDaemon === true || tc?.args?.IsDaemon === 'true'
            );
        } else {
          inDaemonOnlyBatch = false;
        }

        if (typeof rec.content === 'string' && rec.content.trim().length > 0) {
          latestReplyRec = rec;
        }
        continue;
      }

      if (rec.type === 'GENERIC' && typeof rec.content === 'string') {
        if (!inDaemonOnlyBatch) {
          const taskRe = /Tool is running as a background task with task id:\s*([^\s"'`\r\n]+)/gi;
          for (const m of rec.content.matchAll(taskRe)) {
            const cleaned = m[1]?.replace(/[.,;:!?]+$/, '');
            if (cleaned) pendingTaskIds.add(cleaned);
          }
        }
        continue;
      }

      if (rec.type === 'SYSTEM_MESSAGE' && typeof rec.content === 'string') {
        const doneRe = /Task id\s+"([^"]+)"\s+finished/gi;
        for (const m of rec.content.matchAll(doneRe)) {
          if (m[1]) {
            pendingTaskIds.delete(m[1]);
            lastTaskFinishedStep = Math.max(lastTaskFinishedStep, stepIndex);
          }
        }
        if (/All your subagents and background tasks have been stopped/i.test(rec.content)) {
          pendingTaskIds.clear();
        }
      }
    }

    const latestReply = latestReplyRec
      ? {
          stepIndex: typeof latestReplyRec.step_index === 'number' ? latestReplyRec.step_index : 0,
          content: this._resolveFullTranscriptContent(fullTranscriptPath, latestReplyRec),
        }
      : null;

    return {
      lastUserStep,
      latestReply,
      pendingTaskIds: [...pendingTaskIds],
      lastTaskFinishedStep,
    };
  }

  /**
   * Read the latest assistant chat message (PLANNER_RESPONSE) after the last USER_INPUT
   * step in transcript.jsonl (falling back to transcript_full.jsonl if content was truncated).
   * Never returns GENERIC tool-result records so QQ always mirrors Antigravity's exact chat text.
   */
  readLatestAssistantReply(conversationId, minStepIndex = -1) {
    return this.readTranscriptProgress(conversationId, minStepIndex).latestReply?.content || null;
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
