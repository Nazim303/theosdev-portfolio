import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import downloadHandler from '../api/collect-for-what-download.js';
import feedbackHandler from '../api/unlicensed-wizards-feedback.js';

const originalEnvironment = { ...process.env };
const originalFetch = globalThis.fetch;
const downloadEnvironmentKeys = [
  'CFW_PLAYTEST_ACCESS_CODE',
  'CFW_PLAYTEST_S3_BUCKET',
  'CFW_PLAYTEST_S3_REGION',
  'CFW_PLAYTEST_BUILD_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
];

function createResponse() {
  return {
    headers: {},
    statusCode: 0,
    payload: undefined,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
}

function createDownloadRequest({ code = 'test-secret-code', ip, origin = 'https://www.theosdev.web.tr' }) {
  return {
    method: 'POST',
    headers: {
      origin,
      host: 'www.theosdev.web.tr',
      'x-forwarded-host': 'www.theosdev.web.tr',
      'x-forwarded-proto': 'https',
      'content-type': 'application/json',
      'x-real-ip': ip,
    },
    body: { accessCode: code },
  };
}

function configureDownload() {
  process.env.CFW_PLAYTEST_ACCESS_CODE = 'test-secret-code';
  process.env.CFW_PLAYTEST_S3_BUCKET = 'private-test-bucket';
  process.env.CFW_PLAYTEST_S3_REGION = 'us-east-1';
  process.env.CFW_PLAYTEST_BUILD_KEY = 'collect-for-what/playtest-build.zip';
  process.env.AWS_ACCESS_KEY_ID = 'AKIATEST';
  process.env.AWS_SECRET_ACCESS_KEY = 'test-secret-key';
}

afterEach(() => {
  for (const key of downloadEnvironmentKeys) {
    if (originalEnvironment[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnvironment[key];
  }
  if (originalEnvironment.RESEND_API_KEY === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = originalEnvironment.RESEND_API_KEY;
  if (originalEnvironment.RESEND_FROM_EMAIL === undefined) delete process.env.RESEND_FROM_EMAIL;
  else process.env.RESEND_FROM_EMAIL = originalEnvironment.RESEND_FROM_EMAIL;
  globalThis.fetch = originalFetch;
});

test('download authorization rejects a wrong code without requesting the private object', async () => {
  configureDownload();
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return { status: 200, ok: true };
  };
  const response = createResponse();

  await downloadHandler(createDownloadRequest({ code: 'wrong', ip: '192.0.2.10' }), response);

  assert.equal(response.statusCode, 401);
  assert.equal(fetchCalled, false);
  assert.equal(response.payload.downloadUrl, undefined);
});

test('download authorization returns a short-lived URL only after the private build exists', async () => {
  configureDownload();
  let checkedUrl;
  globalThis.fetch = async (url, options) => {
    checkedUrl = new URL(url);
    assert.equal(options.method, 'HEAD');
    return { status: 200, ok: true };
  };
  const response = createResponse();

  await downloadHandler(createDownloadRequest({ ip: '192.0.2.11' }), response);

  const signedUrl = new URL(response.payload.downloadUrl);
  assert.equal(response.statusCode, 200);
  assert.equal(checkedUrl.hostname, 'private-test-bucket.s3.us-east-1.amazonaws.com');
  assert.equal(signedUrl.pathname, '/collect-for-what/playtest-build.zip');
  assert.equal(signedUrl.searchParams.get('X-Amz-Expires'), '300');
  assert.match(signedUrl.searchParams.get('response-content-disposition'), /collect-for-what-playtest\.zip/);
  assert.ok(signedUrl.searchParams.has('X-Amz-Signature'));
  assert.equal(response.payload.downloadUrl.includes('test-secret-code'), false);
});

test('download authorization does not report success when the build is missing', async () => {
  configureDownload();
  globalThis.fetch = async () => ({ status: 404, ok: false });
  const response = createResponse();

  await downloadHandler(createDownloadRequest({ ip: '192.0.2.12' }), response);

  assert.equal(response.statusCode, 503);
  assert.equal(response.payload.downloadUrl, undefined);
});

test('download authorization fails closed when private storage is not configured', async () => {
  for (const key of downloadEnvironmentKeys) delete process.env[key];
  const response = createResponse();

  await downloadHandler(createDownloadRequest({ ip: '192.0.2.13' }), response);

  assert.equal(response.statusCode, 503);
  assert.equal(response.payload.downloadUrl, undefined);
});

test('download authorization rate-limits repeated attempts from one IP', async () => {
  configureDownload();
  const ip = '192.0.2.99';

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = createResponse();
    await downloadHandler(createDownloadRequest({ code: 'wrong', ip }), response);
    assert.equal(response.statusCode, 401);
  }

  const response = createResponse();
  await downloadHandler(createDownloadRequest({ code: 'wrong', ip }), response);
  assert.equal(response.statusCode, 429);
});

test('Collect For What feedback emails include optional category and player count', async () => {
  process.env.RESEND_API_KEY = 'test-key';
  process.env.RESEND_FROM_EMAIL = 'test@example.com';
  let mail;
  globalThis.fetch = async (_url, options) => {
    mail = JSON.parse(options.body);
    return { ok: true, status: 200 };
  };
  const response = createResponse();
  const startedAt = Date.now() - 4000;

  await feedbackHandler({
    method: 'POST',
    headers: {
      origin: 'https://www.theosdev.web.tr',
      host: 'www.theosdev.web.tr',
      'x-forwarded-host': 'www.theosdev.web.tr',
      'x-forwarded-proto': 'https',
      'content-type': 'application/json',
      'x-real-ip': '192.0.2.40',
    },
    body: {
      type: 'collect-for-what-feedback',
      message: 'A strange space junk bug happened during the shift.',
      feedbackType: 'Bug Report',
      playerCount: '3 Players',
      startedAt,
    },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(mail.subject, 'COLLECT FOR WHAT Playtest Feedback');
  assert.match(mail.text, /Feedback type: Bug Report/);
  assert.match(mail.text, /Number of players: 3 Players/);
});

test('existing Unlicensed Wizards feedback email is unaffected', async () => {
  process.env.RESEND_API_KEY = 'test-key';
  process.env.RESEND_FROM_EMAIL = 'test@example.com';
  let mail;
  globalThis.fetch = async (_url, options) => {
    mail = JSON.parse(options.body);
    return { ok: true, status: 200 };
  };
  const response = createResponse();

  await feedbackHandler({
    method: 'POST',
    headers: {
      origin: 'https://www.theosdev.web.tr',
      host: 'www.theosdev.web.tr',
      'x-forwarded-host': 'www.theosdev.web.tr',
      'x-forwarded-proto': 'https',
      'content-type': 'application/json',
      'x-real-ip': '192.0.2.41',
    },
    body: {
      type: 'feedback',
      message: 'Unlicensed Wizards feedback still arrives.',
      startedAt: Date.now() - 4000,
    },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(mail.subject, 'UnlicensedWizards Playtest Feedback');
});
