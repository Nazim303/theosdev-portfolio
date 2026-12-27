import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const rateLimitWindowMs = 15 * 60 * 1000;
const maxAttemptsPerWindow = 5;
// This best-effort limit is local to each serverless function instance.
const attemptsByIp = new Map();

function respond(response, status, payload) {
  response.status(status).json(payload);
}

function asString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isSameOrigin(request) {
  const origin = asString(request.headers.origin);
  const host = asString(request.headers['x-forwarded-host'] || request.headers.host);
  const protocol = asString(request.headers['x-forwarded-proto']) || 'https';
  if (!origin || !host || !['http', 'https'].includes(protocol)) return false;

  try {
    return new URL(origin).origin === `${protocol}://${host}`;
  } catch {
    return false;
  }
}

function isRateLimited(ip, now) {
  const recentAttempts = (attemptsByIp.get(ip) || []).filter((time) => now - time < rateLimitWindowMs);
  if (recentAttempts.length >= maxAttemptsPerWindow) {
    attemptsByIp.delete(ip);
    attemptsByIp.set(ip, recentAttempts);
    return true;
  }

  recentAttempts.push(now);
  attemptsByIp.delete(ip);
  attemptsByIp.set(ip, recentAttempts);

  if (attemptsByIp.size > 1000) {
    for (const [key, timestamps] of attemptsByIp) {
      if (timestamps.every((time) => now - time >= rateLimitWindowMs)) attemptsByIp.delete(key);
    }
  }
  while (attemptsByIp.size > 1000) {
    const leastRecentIp = attemptsByIp.keys().next().value;
    if (!leastRecentIp) break;
    attemptsByIp.delete(leastRecentIp);
  }
  return false;
}

function awsEncode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function hmac(key, value, encoding) {
  const digest = createHmac('sha256', key).update(value, 'utf8');
  return encoding ? digest.digest(encoding) : digest.digest();
}

function presignS3Request({ method, bucket, region, objectKey, accessKey, secretKey, expiresSeconds, disposition }) {
  const host = `${bucket}.s3.${region}.amazonaws.com`;
  const canonicalUri = `/${objectKey.split('/').map(awsEncode).join('/')}`;
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const parameters = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${accessKey}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expiresSeconds)],
    ['X-Amz-SignedHeaders', 'host'],
  ];

  if (disposition) parameters.push(['response-content-disposition', disposition]);

  const canonicalQuery = parameters
    .map(([key, value]) => [awsEncode(key), awsEncode(value)])
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n');
  const dateKey = hmac(`AWS4${secretKey}`, dateStamp);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, 's3');
  const signingKey = hmac(serviceKey, 'aws4_request');
  const signature = hmac(signingKey, stringToSign, 'hex');

  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function configurationFromEnvironment() {
  const config = {
    accessCode: asString(process.env.CFW_PLAYTEST_ACCESS_CODE),
    bucket: asString(process.env.CFW_PLAYTEST_S3_BUCKET),
    region: asString(process.env.CFW_PLAYTEST_S3_REGION),
    objectKey: asString(process.env.CFW_PLAYTEST_BUILD_KEY),
    accessKey: asString(process.env.AWS_ACCESS_KEY_ID),
    secretKey: asString(process.env.AWS_SECRET_ACCESS_KEY),
  };
  return Object.values(config).every(Boolean) ? config : null;
}

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '2kb',
    },
  },
};

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');

  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return respond(response, 405, { error: 'Method not allowed.' });
  }

  if (!isSameOrigin(request)) return respond(response, 403, { error: 'Request origin was not accepted.' });
  if (!asString(request.headers['content-type']).toLowerCase().includes('application/json')) {
    return respond(response, 415, { error: 'JSON requests are required.' });
  }

  const ip = asString(request.headers['x-real-ip'])
    || asString(request.headers['x-forwarded-for']).split(',')[0].trim();
  if (!ip || isRateLimited(ip, Date.now())) {
    return respond(response, 429, { error: 'Too many attempts. Please try again later.' });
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

  const suppliedCode = asString(body.accessCode);
  if (!suppliedCode || suppliedCode.length > 256) {
    return respond(response, 401, { error: 'Access denied.' });
  }

  const storage = configurationFromEnvironment();
  if (!storage) {
    console.error('COLLECT FOR WHAT playtest download is not configured.');
    return respond(response, 503, { error: 'Download authorization is not configured.' });
  }

  const suppliedDigest = createHash('sha256').update(suppliedCode, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(storage.accessCode, 'utf8').digest();
  if (!timingSafeEqual(suppliedDigest, expectedDigest)) {
    return respond(response, 401, { error: 'Access denied.' });
  }

  try {
    const headUrl = presignS3Request({
      ...storage,
      method: 'HEAD',
      expiresSeconds: 60,
    });
    const headResponse = await fetch(headUrl, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
    if (headResponse.status === 404) {
      return respond(response, 503, { error: 'Playtest build is not available yet.' });
    }
    if (!headResponse.ok) {
      console.error(`COLLECT FOR WHAT private build check returned status ${headResponse.status}.`);
      return respond(response, 502, { error: 'Playtest build could not be checked.' });
    }

    const downloadUrl = presignS3Request({
      ...storage,
      method: 'GET',
      expiresSeconds: 300,
      disposition: 'attachment; filename="collect-for-what-playtest.zip"',
    });
    return respond(response, 200, { downloadUrl });
  } catch (error) {
    console.error('Unable to authorize COLLECT FOR WHAT playtest download.', error);
    return respond(response, 502, { error: 'Playtest build could not be reached.' });
  }
}
