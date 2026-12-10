const feedbackRecipient = 'nazimbeyaz11@gmail.com';
const rateLimitWindowMs = 10 * 60 * 1000;
const maxRequestsPerWindow = 3;
const requestsByIp = new Map();

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '8kb'
    }
  }
};

function respond(response, status, payload) {
  response.status(status).json(payload);
}

function asString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanText(value) {
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function isValidEmail(value) {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function isSameOrigin(request) {
  const origin = asString(request.headers.origin);
  const host = asString(request.headers['x-forwarded-host'] || request.headers.host);
  const protocol = asString(request.headers['x-forwarded-proto']) || 'https';

  if (!origin || !host || (protocol !== 'http' && protocol !== 'https')) return false;

  try {
    const parsedOrigin = new URL(origin);
    return parsedOrigin.origin === `${protocol}://${host}`;
  } catch {
    return false;
  }
}

function isRateLimited(ip, now) {
  const previous = requestsByIp.get(ip) || [];
  const recent = previous.filter((timestamp) => now - timestamp < rateLimitWindowMs);

  if (recent.length >= maxRequestsPerWindow) {
    requestsByIp.set(ip, recent);
    return true;
  }

  recent.push(now);
  requestsByIp.set(ip, recent);

  if (requestsByIp.size > 1000) {
    for (const [key, timestamps] of requestsByIp) {
      if (timestamps.every((timestamp) => now - timestamp >= rateLimitWindowMs)) {
        requestsByIp.delete(key);
      }
    }
  }

  return false;
}

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');

  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return respond(response, 405, { error: 'Method not allowed.' });
  }

  if (!isSameOrigin(request)) {
    return respond(response, 403, { error: 'Request origin was not accepted.' });
  }

  if (!asString(request.headers['content-type']).toLowerCase().includes('application/json')) {
    return respond(response, 415, { error: 'JSON requests are required.' });
  }

  const forwardedIp = asString(request.headers['x-real-ip'])
    || asString(request.headers['x-forwarded-for']).split(',')[0].trim();

  if (!forwardedIp || isRateLimited(forwardedIp, Date.now())) {
    return respond(response, 429, { error: 'Too many submissions. Please try again later.' });
  }

  let body = request.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return respond(response, 400, { error: 'Invalid request body.' });
    }
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return respond(response, 400, { error: 'Invalid request body.' });
  }

  const { name, email, message, website, startedAt } = body;

  if (asString(website)) {
    return respond(response, 200, { ok: true });
  }

  const elapsedMs = Date.now() - Number(startedAt);
  if (!Number.isFinite(elapsedMs) || elapsedMs < 1800 || elapsedMs > 2 * 60 * 60 * 1000) {
    return respond(response, 200, { ok: true });
  }

  const safeName = cleanText(asString(name)).slice(0, 100);
  const safeEmail = asString(email).slice(0, 254);
  const safeMessage = cleanText(asString(message));

  if (safeMessage.length < 10 || safeMessage.length > 5000) {
    return respond(response, 400, { error: 'Feedback must be between 10 and 5000 characters.' });
  }

  if (safeEmail && !isValidEmail(safeEmail)) {
    return respond(response, 400, { error: 'Enter a valid email address or leave it empty.' });
  }

  const apiKey = process.env.RESEND_API_KEY;
  const sender = process.env.RESEND_FROM_EMAIL;
  if (!apiKey || !sender) {
    console.error('UnlicensedWizards feedback mail is not configured.');
    return respond(response, 503, { error: 'Feedback email is not configured yet.' });
  }

  const lines = [
    'New UnlicensedWizards playtest feedback',
    '',
    `Name: ${safeName || 'Not provided'}`,
    `Reply email: ${safeEmail || 'Not provided'}`,
    '',
    'Feedback:',
    safeMessage
  ];

  try {
    const mailResponse = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: sender,
        to: [feedbackRecipient],
        reply_to: safeEmail || undefined,
        subject: 'UnlicensedWizards Playtest Feedback',
        text: lines.join('\n')
      }),
      signal: AbortSignal.timeout(10000)
    });

    if (!mailResponse.ok) {
      console.error(`Resend rejected playtest feedback with status ${mailResponse.status}.`);
      return respond(response, 502, { error: 'Feedback could not be delivered right now.' });
    }

    return respond(response, 200, { ok: true });
  } catch (error) {
    console.error('Unable to deliver UnlicensedWizards playtest feedback.', error);
    return respond(response, 502, { error: 'Feedback could not be delivered right now.' });
  }
}
