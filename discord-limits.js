const { DefaultRestOptions } = require('discord.js');

const MAX_WAIT_MS = 30 * 1000;
const DEFAULT_BLOCK_SECONDS = 60;

let blockedUntil = 0;

function blockedResponse(seconds) {
  return new Response(JSON.stringify({ message: 'Blocked by Discord', retry_after: seconds }), {
    status: 429,
    headers: { 'Content-Type': 'application/json', 'Retry-After': String(seconds) }
  });
}

// Normal rate limits come with a scope header. A 429 without one means Discord has blocked
// the whole IP, and every request sent during that time only makes it last longer.
async function makeRequest(url, init) {
  const waitMs = blockedUntil - Date.now();
  if (waitMs > 0) return blockedResponse(Math.ceil(waitMs / 1000));

  const res = await DefaultRestOptions.makeRequest(url, init);
  if (res.status !== 429 || res.headers.has('x-ratelimit-scope') || res.headers.has('x-ratelimit-global')) return res;

  const seconds = Number(res.headers.get('retry-after')) || DEFAULT_BLOCK_SECONDS;
  blockedUntil = Math.max(blockedUntil, Date.now() + seconds * 1000);
  console.error(`[Discord Limits] This IP is blocked by Discord. Pausing all requests for ${seconds}s.`);
  return blockedResponse(seconds);
}

// discord.js retries a 429 forever by default. Clicks expire after 3 seconds, so retrying them
// is pointless. Login is the one thing that should always wait for its turn.
function rejectOnRateLimit({ route, retryAfter }) {
  if (route.startsWith('/interactions')) return true;
  return retryAfter > MAX_WAIT_MS && !route.startsWith('/gateway');
}

// True when trying the same thing again can't work: no permission, expired click or rate limited
function isHopeless(err) {
  return [401, 403, 404, 429].includes(err?.status) || err?.name?.startsWith('RateLimitError') || err?.code === 40060;
}

module.exports = {
  isHopeless,
  restOptions: { makeRequest, rejectOnRateLimit, invalidRequestWarningInterval: 500 }
};
