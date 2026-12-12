import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class StateStore {
  /**
   * @param {string} stateFilePath
   */
  constructor(stateFilePath) {
    this.stateFilePath = stateFilePath;
    this.state = {
      sessions: {}, // openid -> { conversationId, title, projectId, model, reasoningLevel, updatedAt, lastMsgId }
      msgSeq: {}, // msgId -> number (last used seq, 1..5)
      repliedMsgIds: {}, // msgId -> timestamp (ms)
      seenEventIds: {}, // eventId -> timestamp (ms)
      listSnapshots: {}, // sentBotMsgId -> { type: 'conversations'|'folders', openid, createdAt, items }
      lastListByUser: {}, // openid -> { type, items, msgId, createdAt }
      pairing: null, // { code, createdAt, expiresAt, pairedOpenId, pairedAt }
    };
    this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.stateFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8'));
        this.state = {
          sessions: parsed.sessions || {},
          msgSeq: parsed.msgSeq || {},
          repliedMsgIds: parsed.repliedMsgIds || {},
          seenEventIds: parsed.seenEventIds || {},
          listSnapshots: parsed.listSnapshots || {},
          lastListByUser: parsed.lastListByUser || {},
          pairing: parsed.pairing || null,
        };
      }
    } catch {
      // Ignore corrupt state file and start clean
    }
  }

  _save() {
    this._prune();
    fs.mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
    const tmp = `${this.stateFilePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.stateFilePath);
  }

  _prune() {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const [id, ts] of Object.entries(this.state.seenEventIds)) {
      if (ts < cutoff) delete this.state.seenEventIds[id];
    }
    for (const [id, ts] of Object.entries(this.state.repliedMsgIds)) {
      if (ts < cutoff) {
        delete this.state.repliedMsgIds[id];
        delete this.state.msgSeq[id];
      }
    }
    // Keep up to 200 most recent list snapshots so quoted list messages stay valid long-term
    const snapEntries = Object.entries(this.state.listSnapshots);
    if (snapEntries.length > 200) {
      snapEntries.sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0));
      this.state.listSnapshots = Object.fromEntries(snapEntries.slice(0, 200));
    }
  }

  hasSeenEvent(eventId) {
    if (!eventId) return false;
    return Boolean(this.state.seenEventIds[eventId]);
  }

  markEventSeen(eventId) {
    if (!eventId) return;
    this.state.seenEventIds[eventId] = Date.now();
    this._save();
  }

  getSession(openid) {
    return this.state.sessions[openid] || null;
  }

  setSession(openid, patch) {
    const prev = this.state.sessions[openid] || {};
    this.state.sessions[openid] = {
      ...prev,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this._save();
    return this.state.sessions[openid];
  }

  clearConversation(openid) {
    const prev = this.state.sessions[openid];
    if (!prev) return;
    this.state.sessions[openid] = {
      ...prev,
      conversationId: null,
      title: null,
      projectId: null,
      updatedAt: new Date().toISOString(),
    };
    this._save();
  }

  saveListSnapshot({ openid, type, items, sentMsgId }) {
    const record = {
      type,
      openid,
      items,
      msgId: sentMsgId || null,
      createdAt: Date.now(),
    };
    this.state.lastListByUser[openid] = record;
    if (sentMsgId) {
      this.state.listSnapshots[sentMsgId] = record;
    }
    this._save();
    return record;
  }

  getListSnapshotByMsgId(msgId) {
    if (!msgId) return null;
    return this.state.listSnapshots[msgId] || null;
  }

  getLastListForUser(openid) {
    return this.state.lastListByUser[openid] || null;
  }

  createPairingSession(ttlMs = 10 * 60 * 1000, { claimMode = true, claimTtlMs = 2 * 60 * 1000 } = {}) {
    const code = crypto.randomBytes(3).toString('hex').toUpperCase();
    const now = Date.now();
    this.state.pairing = {
      code,
      createdAt: now,
      expiresAt: now + ttlMs,
      claimMode: Boolean(claimMode),
      claimExpiresAt: claimMode ? now + claimTtlMs : 0,
      pairedOpenId: null,
      pairedAt: null,
    };
    this._save();
    return this.state.pairing;
  }

  cancelPairing() {
    this.state.pairing = null;
    this._save();
  }

  getPairingSession() {
    return this.state.pairing || null;
  }

  tryClaimOwner(openid) {
    const p = this.state.pairing;
    if (!p || !p.claimMode || p.pairedOpenId) {
      return { ok: false, reason: 'no_active_claim' };
    }
    if (Date.now() > (p.claimExpiresAt || 0)) {
      p.claimMode = false;
      this._save();
      return { ok: false, reason: 'expired' };
    }
    p.claimMode = false;
    p.pairedOpenId = openid;
    p.pairedAt = Date.now();
    this._save();
    return { ok: true, pairing: p };
  }

  completePairing(code, openid) {
    const p = this.state.pairing;
    if (!p || !code) return { ok: false, reason: 'no_active_pairing' };
    if (Date.now() > p.expiresAt) return { ok: false, reason: 'expired' };
    if (p.code.toUpperCase() !== String(code).trim().toUpperCase()) {
      return { ok: false, reason: 'mismatch' };
    }
    p.claimMode = false;
    p.pairedOpenId = openid;
    p.pairedAt = Date.now();
    this._save();
    return { ok: true, pairing: p };
  }

  nextMsgSeq(msgId) {
    if (!msgId) return 1;
    const next = (this.state.msgSeq[msgId] || 0) + 1;
    this.state.msgSeq[msgId] = next;
    this._save();
    return next;
  }

  markMsgReplied(msgId) {
    if (!msgId) return;
    this.state.repliedMsgIds[msgId] = Date.now();
    this._save();
  }

  hasRepliedToMsg(msgId) {
    if (!msgId) return false;
    return Boolean(this.state.repliedMsgIds[msgId]);
  }

  listSessions() {
    return { ...this.state.sessions };
  }
}
