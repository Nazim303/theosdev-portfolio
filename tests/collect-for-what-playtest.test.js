import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import feedbackHandler from '../api/unlicensed-wizards-feedback.js';

const originalEnvironment = { ...process.env };
const originalFetch = globalThis.fetch;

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

afterEach(() => {
  if (originalEnvironment.RESEND_API_KEY === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = originalEnvironment.RESEND_API_KEY;
  if (originalEnvironment.RESEND_FROM_EMAIL === undefined) delete process.env.RESEND_FROM_EMAIL;
  else process.env.RESEND_FROM_EMAIL = originalEnvironment.RESEND_FROM_EMAIL;
  globalThis.fetch = originalFetch;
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
