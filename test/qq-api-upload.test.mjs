import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computeFileHashes, MD5_10M_SIZE, QQApiClient } from '../src/qq-api.mjs';

function makeMockFetch(handler) {
  return async (url, init = {}) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.hostname === 'bots.qq.com') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'mock_token', expires_in: 7200 }),
        text: async () => JSON.stringify({ access_token: 'mock_token', expires_in: 7200 }),
      };
    }
    const body = init.body ? JSON.parse(init.body) : null;
    const result = await handler(parsedUrl.pathname, body);
    const status = result?.status || 200;
    const payload = result?.body ?? result;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => '' },
      text: async () => JSON.stringify(payload),
    };
  };
}

test('computeFileHashes computes md5, sha1, and exact first-10MB md5_10m for >10MB files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hash-test-'));

  const smallPath = path.join(tmpDir, 'small.bin');
  const smallBuf = Buffer.from('hello-qq-upload');
  fs.writeFileSync(smallPath, smallBuf);
  const smallHashes = await computeFileHashes(smallPath, smallBuf.length);
  assert.equal(smallHashes.md5_10m, smallHashes.md5);
  assert.equal(
    smallHashes.md5,
    crypto.createHash('md5').update(smallBuf).digest('hex')
  );

  const bigPath = path.join(tmpDir, 'big.bin');
  const bigSize = MD5_10M_SIZE + 4096;
  const bigBuf = Buffer.alloc(bigSize, 0x61);
  // Make tail differ from head
  bigBuf.fill(0x62, MD5_10M_SIZE);
  fs.writeFileSync(bigPath, bigBuf);

  const bigHashes = await computeFileHashes(bigPath, bigSize);
  const expected10m = crypto
    .createHash('md5')
    .update(bigBuf.subarray(0, MD5_10M_SIZE))
    .digest('hex');
  assert.equal(bigHashes.md5_10m, expected10m);
  assert.notEqual(bigHashes.md5_10m, bigHashes.md5);
});

test('QQApiClient.sendC2CFile uses direct base64 upload when fileSize <= directUploadMaxBytes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-direct-test-'));
  const filePath = path.join(tmpDir, 'tiny.txt');
  fs.writeFileSync(filePath, 'tiny payload');

  const calls = [];
  const client = new QQApiClient({
    appId: 'app-1',
    clientSecret: 'sec-1',
    directUploadMaxBytes: 1024,
    maxUploadBytes: 4096,
    fetchImpl: makeMockFetch((apiPath, body) => {
      calls.push({ apiPath, body });
      if (apiPath.endsWith('/files')) return { file_info: 'fi_direct_1' };
      if (apiPath.endsWith('/messages')) return { id: 'msg_direct_1' };
      throw new Error(`Unexpected API call: ${apiPath}`);
    }),
  });

  const res = await client.sendC2CFile({
    openid: 'USER_1',
    fileType: 4,
    filePath,
    caption: 'test',
  });

  assert.equal(res.uploadMode, 'direct');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].apiPath, '/v2/users/USER_1/files');
  assert.equal(
    calls[0].body.file_data,
    Buffer.from('tiny payload').toString('base64')
  );
  assert.equal(calls[1].apiPath, '/v2/users/USER_1/messages');
  assert.equal(calls[1].body.media.file_info, 'fi_direct_1');
});

test('QQApiClient.sendC2CFile performs upload_prepare -> PUT parts -> upload_part_finish -> files -> messages for large files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-chunk-test-'));
  const filePath = path.join(tmpDir, 'large-archive.zip');
  const content = Buffer.alloc(2500);
  for (let i = 0; i < content.length; i += 1) content[i] = i % 251;
  fs.writeFileSync(filePath, content);

  const apiCalls = [];
  const putParts = [];

  const client = new QQApiClient({
    appId: 'app-1',
    clientSecret: 'sec-1',
    directUploadMaxBytes: 1000,
    maxUploadBytes: 10000,
    fetchImpl: makeMockFetch((apiPath, body) => {
      apiCalls.push({ apiPath, body });
      if (apiPath.endsWith('/upload_prepare')) {
        return {
          upload_id: 'up_123',
          block_size: 1000,
          concurrency: 2,
          parts: [
            { index: 1, presigned_url: 'https://cos.example/part1' },
            { index: 2, presigned_url: 'https://cos.example/part2' },
            { index: 3, presigned_url: 'https://cos.example/part3' },
          ],
        };
      }
      if (apiPath.endsWith('/upload_part_finish')) {
        return { ok: true };
      }
      if (apiPath.endsWith('/files')) {
        assert.equal(body.upload_id, 'up_123');
        return { file_info: 'fi_chunk_999', file_uuid: 'uuid-999', ttl: 3600 };
      }
      if (apiPath.endsWith('/messages')) {
        return { id: 'msg_chunk_1' };
      }
      throw new Error(`Unexpected path: ${apiPath}`);
    }),
    putPartImpl: async (url, data) => {
      putParts.push({ url, data: Buffer.from(data) });
      return { status: 200, etag: 'etag' };
    },
  });

  const res = await client.sendC2CFile({
    openid: 'USER_1',
    fileType: 4,
    filePath,
    msgId: 'in_msg_1',
    msgSeq: 3,
  });

  assert.equal(res.uploadMode, 'chunked');
  assert.equal(res.id, 'msg_chunk_1');
  assert.equal(putParts.length, 3);
  putParts.sort((a, b) => a.url.localeCompare(b.url));
  assert.equal(Buffer.concat(putParts.map((p) => p.data)).equals(content), true);

  const finishCalls = apiCalls.filter((c) => c.apiPath.endsWith('/upload_part_finish'));
  assert.equal(finishCalls.length, 3);
  const part3Finish = finishCalls.find((c) => c.body.part_index === 3);
  assert.equal(part3Finish.body.block_size, 500);
});

test('QQApiClient.sendC2CFile falls back to file_type=4 if large rich-media upload_prepare is rejected', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-fallback-test-'));
  const filePath = path.join(tmpDir, 'huge-photo.png');
  fs.writeFileSync(filePath, Buffer.alloc(1500, 0x22));

  const prepareTypes = [];
  const client = new QQApiClient({
    appId: 'app-1',
    clientSecret: 'sec-1',
    directUploadMaxBytes: 1000,
    maxUploadBytes: 10000,
    fetchImpl: makeMockFetch((apiPath, body) => {
      if (apiPath.endsWith('/upload_prepare')) {
        prepareTypes.push(body.file_type);
        if (body.file_type === 1) {
          return { status: 400, body: { err_code: 40001, message: 'image too large' } };
        }
        // Instant upload shortcut on fallback
        return { file_info: 'fi_instant_fallback' };
      }
      if (apiPath.endsWith('/messages')) {
        return { id: 'msg_fb_1' };
      }
      throw new Error(`Unexpected path: ${apiPath}`);
    }),
  });

  const res = await client.sendC2CFile({
    openid: 'USER_1',
    fileType: 1,
    filePath,
  });

  assert.deepEqual(prepareTypes, [1, 4]);
  assert.equal(res.effectiveFileType, 4);
  assert.equal(res.uploadMode, 'chunked');
});

test('QQApiClient.sendC2CFile rejects files exceeding maxUploadBytes before network calls', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-overlimit-test-'));
  const filePath = path.join(tmpDir, 'too-big.bin');
  fs.writeFileSync(filePath, Buffer.alloc(2048, 0x11));

  let called = false;
  const client = new QQApiClient({
    appId: 'app-1',
    clientSecret: 'sec-1',
    directUploadMaxBytes: 512,
    maxUploadBytes: 1024,
    fetchImpl: async () => {
      called = true;
      throw new Error('should not call network');
    },
  });

  await assert.rejects(
    () => client.sendC2CFile({ openid: 'USER_1', fileType: 4, filePath }),
    /超过 QQ 官方机器人单文件上限/
  );
  assert.equal(called, false);
});
