// QQ Official Bot WebSocket Gateway client.
// Intents: GROUP_AND_C2C_EVENT = 1 << 25 (33554432)
const INTENT_GROUP_AND_C2C = 1 << 25;

export class QQWebSocketClient {
  /**
   * @param {{
   *   qqApi: import('./qq-api.mjs').QQApiClient,
   *   bridge: import('./bridge-core.mjs').QQBridgeCore,
   *   logger?: Console
   * }} deps
   */
  constructor({ qqApi, bridge, logger = console }) {
    this.qqApi = qqApi;
    this.bridge = bridge;
    this.logger = logger;

    this.ws = null;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.lastSeq = null;
    this.sessionId = null;
    this.stopped = false;
    this.backoffMs = 2000;
  }

  async start() {
    this.stopped = false;
    await this._connect();
  }

  stop() {
    this.stopped = true;
    this._clearTimers();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.bridge.setTransportStatus?.({
      state: 'offline',
      detail: 'WebSocket 已停止',
    });
  }

  _clearTimers() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  async _connect() {
    if (this.stopped) return;
    this._clearTimers();

    this.bridge.setTransportStatus?.({
      state: 'connecting',
      detail: '正在获取 QQ Gateway 地址…',
    });

    try {
      const gateway = await this.qqApi.getGateway();
      const wsUrl = gateway?.url;
      if (!wsUrl) {
        throw new Error(`Invalid gateway response: ${JSON.stringify(gateway)}`);
      }

      this.logger.log(`[qq-bridge] Connecting to QQ WebSocket Gateway: ${wsUrl}`);
      this.bridge._recordLog?.('info', 'sys', 'ws_connecting', null, `正在连接 QQ 网关：${wsUrl}`);
      this.bridge.setTransportStatus?.({
        state: 'connecting',
        detail: `正在连接 ${wsUrl}…`,
      });

      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.addEventListener('message', (event) => {
        this._handleMessage(String(event.data)).catch((err) => {
          this.logger.error('[qq-bridge] Error processing WS message:', err);
          this.bridge._recordLog?.('error', 'sys', 'ws_msg_error', null, `WS 消息处理异常：${err.message}`);
        });
      });

      ws.addEventListener('close', (event) => {
        const msg = `QQ 网关连接断开 (code=${event.code}, reason=${event.reason || 'none'})`;
        this.logger.warn(`[qq-bridge] ${msg}`);
        this.bridge._recordLog?.('warn', 'sys', 'ws_closed', null, msg);
        if (!this.stopped) {
          this.bridge.setTransportStatus?.({
            state: 'connecting',
            detail: `${msg}，准备重连…`,
          });
          // Force fresh token on auth/session close codes
          if (event.code === 4004 || event.code === 4900 || event.code === 4914) {
            this.sessionId = null;
            this.lastSeq = null;
            this.qqApi._accessToken = null;
            this.qqApi._tokenExpiresAt = 0;
          }
          this._scheduleReconnect();
        }
      });

      ws.addEventListener('error', (err) => {
        const msg = `QQ 网关错误：${err?.message || 'WebSocket error'}`;
        this.logger.error(`[qq-bridge] ${msg}`);
        this.bridge._recordLog?.('error', 'sys', 'ws_error', null, msg);
      });
    } catch (err) {
      const msg = `连接 QQ 网关失败：${err.message}`;
      this.logger.error(`[qq-bridge] ${msg}`);
      this.bridge._recordLog?.('error', 'sys', 'ws_connect_failed', null, msg);
      this.bridge.setTransportStatus?.({
        state: 'error',
        detail: msg,
      });
      this._scheduleReconnect();
    }
  }

  _scheduleReconnect() {
    if (this.stopped) return;
    this._clearTimers();
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 60_000);
    this.logger.log(`[qq-bridge] Reconnecting QQ WebSocket in ${delay}ms...`);
    this.reconnectTimer = setTimeout(() => {
      this._connect();
    }, delay);
  }

  async _handleMessage(raw) {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }

    if (typeof payload.s === 'number') {
      this.lastSeq = payload.s;
    }

    switch (payload.op) {
      case 10: {
        // Hello
        const interval = payload?.d?.heartbeat_interval || 30_000;
        this._startHeartbeat(interval);
        const token = await this.qqApi.getAccessToken();
        if (this.sessionId && this.lastSeq !== null) {
          this._send({
            op: 6,
            d: {
              token: `QQBot ${token}`,
              session_id: this.sessionId,
              seq: this.lastSeq,
            },
          });
        } else {
          this._send({
            op: 2,
            d: {
              token: `QQBot ${token}`,
              intents: INTENT_GROUP_AND_C2C,
              shard: [0, 1],
              properties: {
                $os: process.platform,
                $browser: 'antigravity-qq-bridge',
                $device: 'antigravity-qq-bridge',
              },
            },
          });
        }
        break;
      }
      case 0: {
        // Dispatch
        if (payload.t === 'READY') {
          this.sessionId = payload?.d?.session_id || null;
          this.backoffMs = 2000;
          const botName = payload?.d?.user?.username || 'QQ Bot';
          this.logger.log(
            `[qq-bridge] QQ WebSocket READY (bot=${botName}, session=${this.sessionId || 'unknown'})`
          );
          this.bridge.setTransportStatus?.({
            state: 'online',
            detail: `已连接 QQ 官方 WebSocket 网关`,
            botUsername: botName,
          });
          this.bridge._recordLog?.(
            'info',
            'sys',
            'ws_ready',
            null,
            `QQ 机器人「${botName}」已上线（WebSocket READY）`
          );
          return;
        }
        if (payload.t === 'RESUMED') {
          this.backoffMs = 2000;
          this.logger.log('[qq-bridge] QQ WebSocket RESUMED');
          this.bridge.setTransportStatus?.({
            state: 'online',
            detail: 'QQ 官方 WebSocket 网关已恢复连接',
          });
          this.bridge._recordLog?.('info', 'sys', 'ws_resumed', null, 'QQ 网关连接已恢复（RESUMED）');
          return;
        }
        Promise.resolve(this.bridge.handleDispatchEvent(payload)).catch((err) => {
          this.logger.error('[qq-bridge] Dispatch error:', err);
        });
        break;
      }
      case 7: {
        // Reconnect requested by server
        this.logger.log('[qq-bridge] QQ Gateway requested reconnect');
        this.bridge._recordLog?.('warn', 'sys', 'ws_reconnect_req', null, 'QQ 网关要求重连 (op=7)');
        this.ws?.close();
        break;
      }
      case 9: {
        // Invalid Session
        this.logger.warn('[qq-bridge] QQ Gateway invalid session; clearing session_id');
        this.bridge._recordLog?.('warn', 'sys', 'ws_invalid_session', null, 'QQ 网关会话失效 (op=9)，重新鉴权');
        this.sessionId = null;
        this.lastSeq = null;
        this.ws?.close();
        break;
      }
      case 11:
        // Heartbeat ACK
        break;
      default:
        break;
    }
  }

  _startHeartbeat(intervalMs) {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      this._send({ op: 1, d: this.lastSeq });
    }, intervalMs);
  }

  _send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }
}
