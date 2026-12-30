const crypto = require('crypto');

const DEFAULT_API_BASE = 'https://discord.com/api/v10';
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RETRY_DELAY_MS = 60_000;

function parseRetryMs(bodyRetryAfter, headerRetryAfter, fallbackMs, maxDelayMs) {
  const num = Number(bodyRetryAfter);
  if (bodyRetryAfter !== undefined && bodyRetryAfter !== null && Number.isFinite(num) && num >= 0) {
    return Math.min(Math.max(Math.ceil(num * 1000), 100), maxDelayMs);
  }
  if (headerRetryAfter) {
    const trimmed = String(headerRetryAfter).trim();
    const secs = Number(trimmed);
    if (trimmed && Number.isFinite(secs) && secs >= 0) {
      return Math.min(Math.max(Math.ceil(secs * 1000), 100), maxDelayMs);
    }
    const at = Date.parse(trimmed);
    if (Number.isFinite(at)) {
      return Math.min(Math.max(at - Date.now(), 100), maxDelayMs);
    }
  }
  return Math.min(fallbackMs, maxDelayMs);
}

async function postMessage(channelId, payload, opts = {}) {
  const token = opts.token ?? process.env.DISCORD_BOT_TOKEN;
  const apiBase = (opts.apiBase ?? process.env.DISCORD_API_BASE ?? DEFAULT_API_BASE).replace(/\/+$/, '');
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxDelayMs = opts.maxDelayMs ?? MAX_RETRY_DELAY_MS;
  const baseBackoffMs = opts.baseBackoffMs ?? 1000;

  // Discord may have posted the message although its answer got lost. With the same
  // nonce a retry gets that message back instead of posting it again.
  const body = JSON.stringify({ ...payload, nonce: crypto.randomBytes(12).toString('hex'), enforce_nonce: true });

  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(`${apiBase}/channels/${channelId}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bot ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'github-discord-bot (self-hosted, 1.0)',
        },
        body,
        signal: ac.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      lastErr = ac.signal.aborted
        ? new Error(`discord request timed out after ${timeoutMs}ms`)
        : err;
      if (attempt < maxRetries) {
        const waitMs = Math.min(baseBackoffMs * 2 ** attempt, maxDelayMs);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw lastErr;
    }

    if (res.status === 429) {
      const data = await res.json().catch(() => ({}));
      clearTimeout(timer);
      if (attempt >= maxRetries) {
        throw new Error(`discord 429: rate limited after ${maxRetries + 1} attempts`);
      }
      const retryMs = parseRetryMs(
        data?.retry_after,
        res.headers.get('retry-after'),
        baseBackoffMs * 2 ** attempt,
        maxDelayMs,
      );
      await new Promise((r) => setTimeout(r, retryMs));
      continue;
    }

    if (res.status >= 500) {
      const text = await res.text().catch(() => '');
      clearTimeout(timer);
      lastErr = new Error(`discord ${res.status}: ${text}`);
      if (attempt < maxRetries) {
        const waitMs = Math.min(baseBackoffMs * 2 ** attempt, maxDelayMs);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw lastErr;
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      clearTimeout(timer);
      throw new Error(`discord ${res.status}: ${text}`);
    }

    const json = await res.json();
    clearTimeout(timer);
    console.log(`[discord] posted to channel=${channelId} message_id=${json.id}`);
    return json;
  }

  throw lastErr ?? new Error('discord post failed');
}

module.exports = { postMessage, parseRetryMs };
