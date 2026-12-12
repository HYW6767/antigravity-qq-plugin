import crypto from 'node:crypto';

const QQBOT_HOSTS = {
  production: 'q.qq.com',
  test: 'test.q.qq.com',
};

export const BindStatus = Object.freeze({
  NONE: 0,
  PENDING: 1,
  COMPLETED: 2,
  EXPIRED: 3,
});

export function getQQBotHost(env = 'production') {
  return QQBOT_HOSTS[env] || QQBOT_HOSTS.production;
}

export function generateBindKey() {
  return crypto.randomBytes(32).toString('base64');
}

export function buildConnectUrl(taskId, env = 'production') {
  const host = getQQBotHost(env);
  return `https://${host}/qqbot/openclaw/connect.html?task_id=${encodeURIComponent(taskId)}&_wv=2`;
}

/**
 * Decrypt AES-256-GCM `bot_encrypt_secret` returned by QQ Open Platform.
 * Layout: [12-byte IV][ciphertext][16-byte GCM auth tag], base64-encoded.
 */
export function decryptBindSecret(encryptedBase64, keyBase64) {
  const key = Buffer.from(keyBase64, 'base64');
  const raw = Buffer.from(encryptedBase64, 'base64');
  if (key.length !== 32) {
    throw new Error(`Invalid AES-256 key length: ${key.length}`);
  }
  if (raw.length <= 28) {
    throw new Error(`Encrypted payload too short (${raw.length} bytes)`);
  }
  const iv = raw.subarray(0, 12);
  const authTag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(12, raw.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

async function postJson(url, body, fetchImpl = fetch, timeoutMs = 10_000) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}`);
  }
  return res.json();
}

export async function createBindTask({ env = 'production', fetchImpl = fetch } = {}) {
  const host = getQQBotHost(env);
  const url = `https://${host}/lite/create_bind_task`;
  const key = generateBindKey();
  const resp = await postJson(url, { key }, fetchImpl);
  if (resp?.retcode !== 0) {
    throw new Error(resp?.msg || `create_bind_task failed (retcode=${resp?.retcode})`);
  }
  const taskId = resp?.data?.task_id;
  if (!taskId) {
    throw new Error('create_bind_task: missing task_id');
  }
  return {
    taskId: String(taskId),
    key,
    connectUrl: buildConnectUrl(taskId, env),
  };
}

export async function pollBindResult(taskId, { env = 'production', fetchImpl = fetch } = {}) {
  const host = getQQBotHost(env);
  const url = `https://${host}/lite/poll_bind_result`;
  const resp = await postJson(url, { task_id: taskId }, fetchImpl);
  if (resp?.retcode !== 0) {
    throw new Error(resp?.msg || `poll_bind_result failed (retcode=${resp?.retcode})`);
  }
  return {
    status: resp?.data?.status ?? BindStatus.NONE,
    botAppId: String(resp?.data?.bot_appid ?? ''),
    botEncryptSecret: String(resp?.data?.bot_encrypt_secret ?? ''),
  };
}

/**
 * Holds active QR bind tasks in memory so AES-256 keys never leave the local
 * Node.js process or enter UI / model context.
 */
export class QQBindManager {
  constructor({ env = 'production', fetchImpl = fetch } = {}) {
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.tasks = new Map(); // taskId -> { key, connectUrl, createdAt }
  }

  _prune() {
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const [id, item] of this.tasks.entries()) {
      if (item.createdAt < cutoff) this.tasks.delete(id);
    }
  }

  async start() {
    this._prune();
    const { taskId, key, connectUrl } = await createBindTask({
      env: this.env,
      fetchImpl: this.fetchImpl,
    });
    const createdAt = Date.now();
    this.tasks.set(taskId, { key, connectUrl, createdAt });
    return { taskId, connectUrl, createdAt };
  }

  async poll(taskId) {
    const entry = this.tasks.get(taskId);
    if (!entry) {
      return { status: 'expired', reason: 'unknown_or_expired_task' };
    }
    const res = await pollBindResult(taskId, {
      env: this.env,
      fetchImpl: this.fetchImpl,
    });

    if (res.status === BindStatus.COMPLETED) {
      if (!res.botAppId || !res.botEncryptSecret) {
        throw new Error('QQ Open Platform returned completed status without bot credentials');
      }
      const clientSecret = decryptBindSecret(res.botEncryptSecret, entry.key);
      this.tasks.delete(taskId);
      return {
        status: 'completed',
        appId: res.botAppId,
        clientSecret,
      };
    }

    if (res.status === BindStatus.EXPIRED) {
      this.tasks.delete(taskId);
      return { status: 'expired' };
    }

    return {
      status: 'pending',
      rawStatus: res.status,
    };
  }
}
