import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

const TOKEN_ENDPOINT = 'https://bots.qq.com/app/getAppAccessToken';
const PROD_API_BASE = 'https://api.sgroup.qq.com';
const SANDBOX_API_BASE = 'https://sandbox.api.sgroup.qq.com';

// QQ Official Bot OpenAPI v2 limits:
// - `file_data` (Base64 direct upload) hard cap: 5 MB raw bytes
// - Chunked upload (`upload_prepare` -> COS PUT -> `upload_part_finish` -> `files`) hard cap: 200 MB
export const DIRECT_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_QQ_UPLOAD_BYTES = 200 * 1024 * 1024;
export const MD5_10M_SIZE = 10_002_432;

const MAX_PART_CONCURRENCY = 6;
const PART_UPLOAD_TIMEOUT_MS = 300_000;
const PART_UPLOAD_MAX_RETRIES = 2;
const API_RETRY_MAX_ATTEMPTS = 3;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatSizeMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Compute full MD5, SHA1, and first-10MB MD5 (`md5_10m`) via streaming read
 * so large files never spike RAM.
 */
export function computeFileHashes(filePath, fileSize) {
  return new Promise((resolve, reject) => {
    const md5 = crypto.createHash('md5');
    const sha1 = crypto.createHash('sha1');
    const md5_10m = crypto.createHash('md5');
    const needsMd5_10m = fileSize > MD5_10M_SIZE;
    let consumed = 0;

    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      md5.update(buf);
      sha1.update(buf);
      if (needsMd5_10m) {
        const remaining = MD5_10M_SIZE - consumed;
        if (remaining > 0) {
          md5_10m.update(remaining >= buf.length ? buf : buf.subarray(0, remaining));
        }
      }
      consumed += buf.length;
    });
    stream.on('end', () => {
      const md5Hex = md5.digest('hex');
      const sha1Hex = sha1.digest('hex');
      resolve({
        md5: md5Hex,
        sha1: sha1Hex,
        md5_10m: needsMd5_10m ? md5_10m.digest('hex') : md5Hex,
      });
    });
    stream.on('error', reject);
  });
}

async function readFileSlice(filePath, offset, length) {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const { bytesRead } = await fh.read(buf, totalRead, length - totalRead, offset + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  } finally {
    await fh.close();
  }
}

/**
 * PUT a binary chunk to a Tencent COS presigned URL via raw `node:https` / `node:http`
 * (avoids Node.js 24 undici fetch Content-Length conflicts).
 */
function putBinaryToUrl(presignedUrl, data, signal) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(presignedUrl);
    const transport = parsed.protocol === 'http:' ? http : https;
    const req = transport.request(
      parsed,
      {
        method: 'PUT',
        headers: {
          'Content-Length': String(data.length),
        },
        signal,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const etag = String(res.headers.etag || '').replace(/"/g, '');
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ status: res.statusCode, etag });
          } else {
            const bodyPreview = Buffer.concat(chunks).toString('utf8').slice(0, 160);
            reject(
              new Error(
                `COS PUT failed (HTTP ${res.statusCode} ${res.statusMessage || ''}): ${bodyPreview}`
              )
            );
          }
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end(data);
  });
}

async function runWithConcurrency(tasks, maxConcurrent) {
  const step = Math.max(1, maxConcurrent);
  for (let i = 0; i < tasks.length; i += step) {
    await Promise.all(tasks.slice(i, i + step).map((fn) => fn()));
  }
}

async function withSimpleRetry(fn, maxAttempts = API_RETRY_MAX_ATTEMPTS) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await sleep(500 * attempt);
      }
    }
  }
  throw lastErr;
}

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
   * @param {{
   *   appId: string,
   *   clientSecret: string,
   *   sandbox?: boolean,
   *   fetchImpl?: typeof fetch,
   *   putPartImpl?: (url: string, data: Buffer, signal: AbortSignal) => Promise<{ status: number, etag?: string }>,
   *   directUploadMaxBytes?: number,
   *   maxUploadBytes?: number,
   * }} options
   */
  constructor({
    appId,
    clientSecret,
    sandbox = false,
    fetchImpl = fetch,
    putPartImpl = putBinaryToUrl,
    directUploadMaxBytes = DIRECT_UPLOAD_MAX_BYTES,
    maxUploadBytes = MAX_QQ_UPLOAD_BYTES,
  }) {
    this.appId = appId;
    this.clientSecret = clientSecret;
    this.apiBase = sandbox ? SANDBOX_API_BASE : PROD_API_BASE;
    this.fetchImpl = fetchImpl;
    this.putPartImpl = putPartImpl;
    this.directUploadMaxBytes = directUploadMaxBytes;
    this.maxUploadBytes = maxUploadBytes;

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

  async _putPartWithRetry(presignedUrl, data, partIndex, totalParts) {
    let lastErr;
    for (let attempt = 0; attempt <= PART_UPLOAD_MAX_RETRIES; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PART_UPLOAD_TIMEOUT_MS);
      try {
        await this.putPartImpl(presignedUrl, data, controller.signal);
        return;
      } catch (err) {
        lastErr = err;
        if (attempt < PART_UPLOAD_MAX_RETRIES) {
          await sleep(1000 * 2 ** attempt);
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(
      `分片 ${partIndex}/${totalParts} 上传失败：${lastErr?.message || String(lastErr)}`
    );
  }

  /**
   * Official QQ Bot OpenAPI v2 chunked upload for large local files (> 5 MB, up to 200 MB).
   * Flow: upload_prepare -> COS PUT per part -> upload_part_finish -> POST /files { upload_id }.
   */
  async uploadC2CFileChunked({ openid, fileType = 4, filePath, fileName, fileSize }) {
    const encodedOpenId = encodeURIComponent(openid);
    const resolvedName = fileName || path.basename(filePath);
    const size = typeof fileSize === 'number' ? fileSize : fs.statSync(filePath).size;

    if (size <= 0) {
      throw new Error(`不能发送空文件（0 字节）：${resolvedName}`);
    }
    if (size > this.maxUploadBytes) {
      throw new Error(
        `文件 "${resolvedName}" 大小为 ${formatSizeMb(size)}，超过 QQ 官方机器人单文件上限（${formatSizeMb(this.maxUploadBytes)}）。`
      );
    }

    const hashes = await computeFileHashes(filePath, size);

    const prepareResp = await this.request('POST', `/v2/users/${encodedOpenId}/upload_prepare`, {
      file_type: fileType,
      file_name: resolvedName,
      file_size: size,
      md5: hashes.md5,
      sha1: hashes.sha1,
      md5_10m: hashes.md5_10m,
    });

    // Instant-upload shortcut (秒传) if server returns file_info directly
    if (prepareResp?.file_info) {
      return prepareResp;
    }

    const uploadId = prepareResp?.upload_id;
    const blockSize = Number(prepareResp?.block_size) || this.directUploadMaxBytes;
    const parts = Array.isArray(prepareResp?.parts) ? prepareResp.parts : [];
    if (!uploadId || parts.length === 0) {
      throw new Error(`QQ upload_prepare 返回异常：${JSON.stringify(prepareResp)}`);
    }

    const concurrency = Math.min(
      Math.max(1, Number(prepareResp?.concurrency) || 1),
      MAX_PART_CONCURRENCY
    );

    const tasks = parts.map((part) => async () => {
      const partIndex = Number(part.index);
      const offset = (partIndex - 1) * blockSize;
      const length = Math.min(blockSize, size - offset);
      const partBuffer = await readFileSlice(filePath, offset, length);
      const partMd5 = crypto.createHash('md5').update(partBuffer).digest('hex');

      await this._putPartWithRetry(part.presigned_url, partBuffer, partIndex, parts.length);

      await withSimpleRetry(() =>
        this.request('POST', `/v2/users/${encodedOpenId}/upload_part_finish`, {
          upload_id: uploadId,
          part_index: partIndex,
          block_size: length,
          md5: partMd5,
        })
      );
    });

    await runWithConcurrency(tasks, concurrency);

    return withSimpleRetry(() =>
      this.request('POST', `/v2/users/${encodedOpenId}/files`, {
        upload_id: uploadId,
      })
    );
  }

  /**
   * Upload rich media or file to QQ C2C and send it (msg_type = 7).
   * fileType: 1 = image, 2 = video, 3 = voice, 4 = file
   * Supports local `filePath` (auto-switches to chunked upload > 5 MB, up to 200 MB),
   * public `url`, or base64 `fileData` (<= 5 MB).
   */
  async sendC2CFile({
    openid,
    fileType = 4,
    url,
    filePath,
    fileData,
    fileName,
    caption = '',
    msgId,
    msgSeq = 1,
  }) {
    if (!openid) {
      throw new Error('openid is required for sendC2CFile');
    }
    if (!url && !fileData && !filePath) {
      throw new Error('Either url, filePath, or fileData is required for sendC2CFile');
    }

    const encodedOpenId = encodeURIComponent(openid);
    let uploaded;
    let effectiveFileType = fileType;
    let uploadMode = url ? 'url' : 'direct';

    if (filePath) {
      const stat = fs.statSync(filePath);
      const fileSize = stat.size;
      const resolvedName = fileName || path.basename(filePath);

      if (fileSize <= 0) {
        throw new Error(`不能发送空文件（0 字节）：${resolvedName}`);
      }
      if (fileSize > this.maxUploadBytes) {
        throw new Error(
          `文件 "${resolvedName}" 大小为 ${formatSizeMb(fileSize)}，超过 QQ 官方机器人单文件上限（${formatSizeMb(this.maxUploadBytes)}）。`
        );
      }

      if (fileSize > this.directUploadMaxBytes) {
        uploadMode = 'chunked';
        try {
          uploaded = await this.uploadC2CFileChunked({
            openid,
            fileType: effectiveFileType,
            filePath,
            fileName: resolvedName,
            fileSize,
          });
        } catch (err) {
          // Large images/videos (>20MB/30MB soft limit) may be rejected as rich media;
          // retry once as generic file attachment (file_type=4).
          if (effectiveFileType !== 4) {
            effectiveFileType = 4;
            uploaded = await this.uploadC2CFileChunked({
              openid,
              fileType: 4,
              filePath,
              fileName: resolvedName,
              fileSize,
            });
          } else {
            throw err;
          }
        }
      } else {
        const base64Data = fs.readFileSync(filePath).toString('base64');
        const uploadBody = {
          file_type: effectiveFileType,
          srv_send_msg: false,
          file_data: base64Data,
          file_name: resolvedName,
        };
        uploaded = await this.request('POST', `/v2/users/${encodedOpenId}/files`, uploadBody);
      }
    } else {
      const uploadBody = {
        file_type: effectiveFileType,
        srv_send_msg: false,
      };
      if (url) uploadBody.url = url;
      if (fileData) uploadBody.file_data = fileData;
      if (fileName) uploadBody.file_name = fileName;

      uploaded = await this.request('POST', `/v2/users/${encodedOpenId}/files`, uploadBody);
    }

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
    const sent = await this.request('POST', `/v2/users/${encodedOpenId}/messages`, msgBody);
    return { ...sent, uploadMode, effectiveFileType };
  }

  /**
   * Fetch WebSocket Gateway URL (for legacy/existing WS bots).
   */
  async getGateway() {
    return this.request('GET', '/gateway');
  }
}
