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

  const { type, name, email, message, website, startedAt } = body;

  if (asString(website)) {
    return respond(response, 200, { ok: true });
  }

  const elapsedMs = Date.now() - Number(startedAt);
  if (!Number.isFinite(elapsedMs) || elapsedMs < 1800 || elapsedMs > 2 * 60 * 60 * 1000) {
    return respond(response, 200, { ok: true });
  }

  const safeName = cleanText(asString(name)).slice(0, 100);
  const safeEmail = asString(email).slice(0, 254);
  const requestType = asString(type) || 'feedback';
  let subject;
  let emailText;
  let replyTo;

  if (requestType === 'access-request') {
    const nickname = cleanText(asString(body.nickname)).slice(0, 80);
    const ageText = asString(body.age);
    const age = Number(ageText);
    const dataSharing = asString(body.dataSharing);
    const availability = cleanText(asString(body.availability)).slice(0, 1000);
    const partySizeText = asString(body.partySize);
    const partySize = Number(partySizeText);
    const friendNicknames = cleanText(asString(body.friendNicknames)).slice(0, 500);
    const consent = asString(body.privacyConsent);

    if (!safeEmail || !isValidEmail(safeEmail)) {
      return respond(response, 400, { error: 'Enter a valid email address.' });
    }

    if (!nickname || nickname.length > 80) {
      return respond(response, 400, { error: 'Enter a nickname (up to 80 characters).' });
    }

    if (!/^\d{1,3}$/.test(ageText) || !Number.isInteger(age) || age < 1 || age > 120) {
      return respond(response, 400, { error: 'Enter a valid age.' });
    }

    if (!['yes', 'no', 'unsure'].includes(dataSharing)) {
      return respond(response, 400, { error: 'Choose a data-sharing preference.' });
    }

    if (availability.length < 3) {
      return respond(response, 400, { error: 'Add the dates or times you are available.' });
    }

    if (!/^\d{1,2}$/.test(partySizeText) || !Number.isInteger(partySize) || partySize < 1 || partySize > 20) {
      return respond(response, 400, { error: 'Enter a group size from 1 to 20.' });
    }

    if (consent !== 'yes') {
      return respond(response, 400, { error: 'Consent is required to send this request.' });
    }

    subject = 'UnlicensedWizards Playtest Access Request';
    replyTo = safeEmail;
    emailText = [
      'New UnlicensedWizards playtest access request',
      '',
      `Nickname: ${nickname}`,
      `Age: ${age}`,
      `Email: ${safeEmail}`,
      `Plans to choose anonymous data sharing in-game: ${dataSharing}`,
      `Availability (time zone as provided): ${availability}`,
      `Preferred group size (including requester): ${partySize}`,
      `Friends' nicknames: ${friendNicknames || 'Not provided'}`,
      '',
      'The data-sharing preference is for planning only; the in-game choice remains authoritative.'
    ].join('\n');
  } else if (requestType === 'feedback') {
    const safeMessage = cleanText(asString(message));

    if (safeMessage.length < 10 || safeMessage.length > 5000) {
      return respond(response, 400, { error: 'Feedback must be between 10 and 5000 characters.' });
    }

    if (safeEmail && !isValidEmail(safeEmail)) {
      return respond(response, 400, { error: 'Enter a valid email address or leave it empty.' });
    }

    subject = 'UnlicensedWizards Playtest Feedback';
    replyTo = safeEmail || undefined;
    emailText = [
      'New UnlicensedWizards playtest feedback',
      '',
      `Name: ${safeName || 'Not provided'}`,
      `Reply email: ${safeEmail || 'Not provided'}`,
      '',
      'Feedback:',
      safeMessage
    ].join('\n');
  } else if (requestType === 'collect-for-what-feedback') {
    const safeMessage = cleanText(asString(message));
    const feedbackType = asString(body.feedbackType);
    const playerCount = asString(body.playerCount);
    const allowedFeedbackTypes = [
      'General Feedback',
      'Bug Report',
      'Multiplayer Issue',
      'Game Balance',
      'Feature Suggestion',
      'Something Weird Happened',
      'Genel geri bildirim',
      'Hata bildirimi',
      'Çok oyunculu sorun',
      'Oyun dengesi',
      'Özellik önerisi',
      'Tuhaf bir şey oldu'
    ];
    const allowedPlayerCounts = [
      'Solo',
      '2 Players',
      '3 Players',
      '4 Players',
      'Tek kişi',
      '2 oyuncu',
      '3 oyuncu',
      '4 oyuncu'
    ];

    if (safeMessage.length < 10 || safeMessage.length > 5000) {
      return respond(response, 400, { error: 'Feedback must be between 10 and 5000 characters.' });
    }

    if (safeEmail && !isValidEmail(safeEmail)) {
      return respond(response, 400, { error: 'Enter a valid email address or leave it empty.' });
    }

    if (feedbackType && !allowedFeedbackTypes.includes(feedbackType)) {
      return respond(response, 400, { error: 'Choose a valid feedback type.' });
    }

    if (playerCount && !allowedPlayerCounts.includes(playerCount)) {
      return respond(response, 400, { error: 'Choose a valid player count.' });
    }

    subject = 'COLLECT FOR WHAT Playtest Feedback';
    replyTo = safeEmail || undefined;
    emailText = [
      'New COLLECT FOR WHAT playtest feedback',
      '',
      `Name: ${safeName || 'Not provided'}`,
      `Reply email: ${safeEmail || 'Not provided'}`,
      `Number of players: ${playerCount || 'Not provided'}`,
      `Feedback type: ${feedbackType || 'Not provided'}`,
      '',
      'Feedback:',
      safeMessage
    ].join('\n');
  } else {
    return respond(response, 400, { error: 'Unknown submission type.' });
  }

  const apiKey = process.env.RESEND_API_KEY;
  const sender = process.env.RESEND_FROM_EMAIL;
  if (!apiKey || !sender) {
    console.error('UnlicensedWizards feedback mail is not configured.');
    return respond(response, 503, { error: 'Feedback email is not configured yet.' });
  }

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
        reply_to: replyTo,
        subject,
        text: emailText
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
