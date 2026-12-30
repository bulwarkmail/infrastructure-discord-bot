const assert = require('node:assert/strict');
const http = require('node:http');
const { after, before, describe, it } = require('node:test');

let server;
let apiBase = '';
let mode = 'ok';
let calls = 0;
const bodies = [];

before(async () => {
  server = http.createServer((req, res) => {
    calls++;
    let raw = '';
    req.on('data', (d) => { raw += d; }).on('end', () => bodies.push(JSON.parse(raw)));
    if (mode === 'always-429') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ retry_after: 0.01 }));
      return;
    }
    if (mode === 'header-429-once' && calls === 1) {
      res.writeHead(429, { 'content-type': 'text/html', 'retry-after': '0' });
      res.end('<html>rate limited</html>');
      return;
    }
    if (mode === '503-once' && calls === 1) {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('service unavailable');
      return;
    }
    if (mode === '403') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 50013, message: 'Missing Permissions' }));
      return;
    }
    if (mode === 'hang') {
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: '999' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  apiBase = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('discord postMessage resilience', () => {
  it('sends a retry with the same nonce, so Discord posts the message once', async () => {
    const { postMessage } = require('../src/discord');
    calls = 0;
    mode = '503-once';
    bodies.length = 0;
    await postMessage('123', { content: '@everyone' }, { apiBase, token: 'tok', baseBackoffMs: 10 });
    await postMessage('123', { content: '@everyone' }, { apiBase, token: 'tok', baseBackoffMs: 10 });
    const [first, retry, other] = bodies;
    assert.equal(first.enforce_nonce, true);
    assert.ok(first.nonce.length > 0 && first.nonce.length <= 25);
    assert.equal(retry.nonce, first.nonce);
    assert.notEqual(other.nonce, first.nonce);
  });

  it('caps 429 retries instead of recursing forever', async () => {
    const { postMessage } = require('../src/discord');
    calls = 0;
    mode = 'always-429';
    await assert.rejects(
      () => postMessage('123', { content: 'hi' }, { apiBase, token: 'tok', maxRetries: 2, maxDelayMs: 50, baseBackoffMs: 10 }),
      /discord 429/,
    );
    assert.equal(calls, 3);
  });

  it('recovers from non-JSON 429 with Retry-After and transient 503', async () => {
    const { postMessage } = require('../src/discord');
    calls = 0;
    mode = 'header-429-once';
    const r1 = await postMessage('123', { content: 'hi' }, { apiBase, token: 'tok', maxRetries: 2, maxDelayMs: 50, baseBackoffMs: 10 });
    assert.equal(r1.id, '999');
    assert.equal(calls, 2);

    calls = 0;
    mode = '503-once';
    const r2 = await postMessage('123', { content: 'hi' }, { apiBase, token: 'tok', maxRetries: 2, maxDelayMs: 50, baseBackoffMs: 10 });
    assert.equal(r2.id, '999');
    assert.equal(calls, 2);
  });

  it('fails immediately on 403 Missing Permissions without retrying', async () => {
    const { postMessage } = require('../src/discord');
    calls = 0;
    mode = '403';
    await assert.rejects(
      () => postMessage('123', { content: 'hi' }, { apiBase, token: 'tok', maxRetries: 3, baseBackoffMs: 10 }),
      /discord 403/,
    );
    assert.equal(calls, 1);
  });

  it('aborts hung Discord requests after timeoutMs', async () => {
    const { postMessage } = require('../src/discord');
    calls = 0;
    mode = 'hang';
    await assert.rejects(
      () => postMessage('123', { content: 'hi' }, { apiBase, token: 'tok', maxRetries: 0, timeoutMs: 80 }),
      /timed out/,
    );
    assert.equal(calls, 1);
  });

  it('guards NaN and negative retry_after values', () => {
    const { parseRetryMs } = require('../src/discord');
    assert.equal(parseRetryMs('not-a-number', null, 1000, 60000), 1000);
    assert.equal(parseRetryMs(-5, null, 1000, 60000), 1000);
    assert.equal(parseRetryMs(9999, null, 1000, 60000), 60000);
  });
});
