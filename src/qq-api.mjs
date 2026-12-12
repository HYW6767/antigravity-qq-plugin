const TOKEN_ENDPOINT = 'https://bots.qq.com/app/getAppAccessToken';
const PROD_API_BASE = 'https://api.sgroup.qq.com';
const SANDBOX_API_BASE = 'https://sandbox.api.sgroup.qq.com';

// QQ C2C text messages have a practical length limit (~2000 chars);
// keep chunks safely under 1500 chars and preserve newlines when splitting.
export function splitMessageChunks(text, maxChunkLen = 1500, maxChunks = 4) {
  const normalized = String(text ?? '').trim();
  if (!normalized) return [];
  if (normalized.length <= maxChunkLen) return [normalized];

  const chunks = [];
  let remaining = normalized;

  while (remaining.length > 0 && chunks.length < maxChunks) {
    if (remaining.length <= maxChunkLen) {
      chunks.push(remaining);
      remaining = '';
      break;
    }

    // Reserve space for truncation notice on the last allowed chunk
    const isLastAllowed = chunks.length === maxChunks - 1;
    const limit = isLastAllowed ? maxChunkLen - 40 : maxChunkLen;

    let cut = remaining.lastIndexOf('\n', limit);
    if (cut < Math.floor(limit * 0.4)) {
      cut = remaining.lastIndexOf(' ', limit);
    }
    if (cut < Math.floor(limit * 0.4)) {
      cut = limit;
    }

    let piece = remaining.slice(0, cut).trimEnd();
    remaining = remaining.slice(cut).trimStart();

    if (isLastAllowed && remaining.length > 0) {
      piece += '\n\n…（内容较长已截断，完整结果请在电脑 Antigravity 查看）';
      remaining = '';
    }
    chunks.push(piece);
  }

  return chunks;
}

export class QQApiClient {
  /**
   * @param {{ appId: string, clientSecret: string, sandbox?: boolean, fetchImpl?: typeof fetch }} options
   */
  constructor({ appId, clientSecret, sandbox = false, fetchImpl = fetch }) {
    this.appId = appId;
    this.clientSecret = clientSecret;
    this.apiBase = sandbox ? SANDBOX_API_BASE : PROD_API_BASE;
    this.fetchImpl = fetchImpl;

    this._accessToken = null;
    this._tokenExpiresAt = 0;
    this._tokenPromise = null;
  }

  async getAccessToken(forceRefresh = false) {
    const now = Date.now();
    // Refresh 60 seconds before expiry as recommended by QQ Bot OpenAPI docs
    if (!forceRefresh && this._accessToken && now < this._tokenExpiresAt - 60_000) {
      return this._accessToken;
    }
    if (this._tokenPromise) {
      return this._tokenPromise;
    }

    this._tokenPromise = (async () => {
      const res = await this.fetchImpl(TOKEN_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appId: this.appId,
          clientSecret: this.clientSecret,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) {
        throw new Error(
          `Failed to obtain QQ access_token (HTTP ${res.status}): ${JSON.stringify(data)}`
        );
      }

      const expiresInSec = Number(data.expires_in) || 7200;
      this._accessToken = data.access_token;
      this._tokenExpiresAt = Date.now() + expiresInSec * 1000;
      return this._accessToken;
    })();

    try {
      return await this._tokenPromise;
    } finally {
      this._tokenPromise = null;
    }
  }

  async request(method, apiPath, body = undefined, retryOnAuth = true) {
    const token = await this.getAccessToken();
    const url = `${this.apiBase}${apiPath}`;
    const headers = {
      Authorization: `QQBot ${token}`,
      'Content-Type': 'application/json',
    };

    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    if (res.status === 401 && retryOnAuth) {
      await this.getAccessToken(true);
      return this.request(method, apiPath, body, false);
    }

    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }

    if (!res.ok || (typeof json.err_code === 'number' && json.err_code !== 0)) {
      const traceId = res.headers?.get?.('X-Tps-trace-ID') || json.trace_id || '';
      throw new Error(
        `QQ API ${method} ${apiPath} failed (HTTP ${res.status}${traceId ? `, trace=${traceId}` : ''}): ${JSON.stringify(json)}`
      );
    }

    return json;
  }

  /**
   * Send a C2C (private chat) text message to a QQ user.
   * @param {{ openid: string, content: string, msgId?: string, msgSeq?: number }} params
   */
  async sendC2CMessage({ openid, content, msgId, msgSeq = 1 }) {
    if (!openid) {
      throw new Error('openid is required for sendC2CMessage');
    }
    const payload = {
      content: String(content ?? ''),
      msg_type: 0,
    };
    if (msgId) {
      payload.msg_id = msgId;
      payload.msg_seq = msgSeq;
    }
    return this.request('POST', `/v2/users/${encodeURIComponent(openid)}/messages`, payload);
  }

  /**
   * Upload rich media or file to QQ C2C and send it (msg_type = 7).
   * fileType: 1 = image, 2 = video, 3 = voice, 4 = file
   * Supports either public `url` or base64 `fileData` (+ optional `fileName`).
   * @param {{
   *   openid: string,
   *   fileType?: number,
   *   url?: string,
   *   fileData?: string,
   *   fileName?: string,
   *   caption?: string,
   *   msgId?: string,
   *   msgSeq?: number
   * }} params
   */
  async sendC2CFile({
    openid,
    fileType = 4,
    url,
    fileData,
    fileName,
    caption = '',
    msgId,
    msgSeq = 1,
  }) {
    if (!openid) {
      throw new Error('openid is required for sendC2CFile');
    }
    if (!url && !fileData) {
      throw new Error('Either url or fileData is required for sendC2CFile');
    }
    const uploadBody = {
      file_type: fileType,
      srv_send_msg: false,
    };
    if (url) uploadBody.url = url;
    if (fileData) uploadBody.file_data = fileData;
    if (fileName) uploadBody.file_name = fileName;

    const uploaded = await this.request(
      'POST',
      `/v2/users/${encodeURIComponent(openid)}/files`,
      uploadBody
    );
    const fileInfo = uploaded?.file_info;
    if (!fileInfo) {
      throw new Error(`QQ file upload did not return file_info: ${JSON.stringify(uploaded)}`);
    }

    const msgBody = {
      content: caption || ' ',
      msg_type: 7,
      media: { file_info: fileInfo },
    };
    if (msgId) {
      msgBody.msg_id = msgId;
      msgBody.msg_seq = msgSeq;
    }
    return this.request('POST', `/v2/users/${encodeURIComponent(openid)}/messages`, msgBody);
  }

  /**
   * Fetch WebSocket Gateway URL (for legacy/existing WS bots).
   */
  async getGateway() {
    return this.request('GET', '/gateway');
  }
}
