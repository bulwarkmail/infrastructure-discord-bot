const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { describe, it } = require('node:test');
const { WebSocketServer } = require('ws');
const { startPresence } = require('../src/presence');
const { createApp } = require('../src/index');

describe('gateway presence lifecycle', () => {
  it('detects missed heartbeat ACK (zombie socket) and reconnects, and replies to op 1', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((resolve) => wss.once('listening', resolve));
    const port = wss.address().port;
    let connections = 0;
    let op1Replies = 0;
    let reconnectedResolve;
    const reconnected = new Promise((r) => { reconnectedResolve = r; });

    wss.on('connection', (ws) => {
      connections++;
      const connNo = connections;
      ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60 } }));
      if (connNo === 1) {
        // Ask for an immediate heartbeat, then intentionally never send op 11 ACK.
        ws.send(JSON.stringify({ op: 1, d: null }));
      } else {
        ws.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: {} }));
        reconnectedResolve();
      }
      ws.on('message', (raw) => {
        const m = JSON.parse(raw);
        if (m.op === 1) op1Replies++;
      });
    });

    const handle = startPresence('fake-token', {
      gatewayUrl: `ws://127.0.0.1:${port}`,
      reconnectBaseMs: 30,
      maxReconnectMs: 100,
    });
    try {
      await Promise.race([
        reconnected,
        new Promise((_, rej) => setTimeout(() => rej(new Error('did not reconnect after zombie heartbeat')), 2000)),
      ]);
      assert.ok(connections >= 2, `expected reconnect, got ${connections} connections`);
      assert.ok(op1Replies >= 2, `expected heartbeat messages, got ${op1Replies}`);
    } finally {
      handle.stop();
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => wss.close(resolve));
    }
  });

  it('gives the first heartbeat a whole interval to be answered', async (t) => {
    t.mock.method(Math, 'random', () => 0.99);
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((resolve) => wss.once('listening', resolve));
    let connections = 0;
    wss.on('connection', (ws) => {
      connections++;
      ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 200 } }));
      ws.on('message', (raw) => {
        if (JSON.parse(raw).op === 1) setTimeout(() => ws.send(JSON.stringify({ op: 11 })), 50);
      });
    });
    const handle = startPresence('fake-token', { gatewayUrl: `ws://127.0.0.1:${wss.address().port}`, reconnectBaseMs: 10 });
    try {
      await new Promise((r) => setTimeout(r, 700));
      assert.equal(connections, 1);
    } finally {
      handle.stop();
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => wss.close(resolve));
    }
  });

  it('stops reconnecting on fatal close code 4004 (invalid token)', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((resolve) => wss.once('listening', resolve));
    const port = wss.address().port;
    let connections = 0;
    wss.on('connection', (ws) => {
      connections++;
      ws.close(4004, 'Authentication failed');
    });

    const handle = startPresence('bad-token', {
      gatewayUrl: `ws://127.0.0.1:${port}`,
      reconnectBaseMs: 25,
      maxReconnectMs: 50,
    });
    try {
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(connections, 1);
    } finally {
      handle.stop();
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => wss.close(resolve));
    }
  });
});

describe('webhook endpoint with local Discord double', () => {
  it('validates signature, rejects malformed JSON with 400, deduplicates deliveries, and posts to Discord', async () => {
    const posted = [];
    const discordServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        posted.push({ url: req.url, body: JSON.parse(body) });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'm1' }));
      });
    });
    await new Promise((r) => discordServer.listen(0, '127.0.0.1', r));
    process.env.DISCORD_API_BASE = `http://127.0.0.1:${discordServer.address().port}`;
    process.env.DISCORD_BOT_TOKEN = 'bot-tok';
    process.env.DISCORD_LOG_CHANNEL_ID = 'log-ch';
    process.env.DISCORD_RELEASE_CHANNEL_ID = 'rel-ch';

    const secret = 'webhook-secret';
    const app = createApp({ secret });
    const botServer = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${botServer.address().port}`;

    try {
      const badJson = await fetch(`${base}/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not-json',
      });
      assert.equal(badJson.status, 400);

      const payload = JSON.stringify({
        ref: 'refs/heads/main',
        repository: { full_name: 'bulwarkmail/demo', html_url: 'https://github.com/bulwarkmail/demo' },
        sender: { avatar_url: 'https://example.org/a.png' },
        compare: 'https://github.com/bulwarkmail/demo/compare/a...b',
        commits: [{ id: '1234567890', url: 'https://github.com/bulwarkmail/demo/commit/1234567', message: 'hello', author: { name: 'Alice' } }],
      });
      const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(payload).digest('hex');

      const badSig = await fetch(`${base}/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'push', 'X-Hub-Signature-256': 'sha256=bad' },
        body: payload,
      });
      assert.equal(badSig.status, 401);

      const headers = {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'push',
        'X-GitHub-Delivery': 'deliv-1',
        'X-Hub-Signature-256': sig,
      };
      const r1 = await fetch(`${base}/webhook`, { method: 'POST', headers, body: payload });
      assert.equal(r1.status, 202);
      const r2 = await fetch(`${base}/webhook`, { method: 'POST', headers, body: payload });
      assert.equal(r2.status, 202);

      // Give async handler time to post to local Discord double.
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(posted.length, 1);
      assert.equal(posted[0].url, '/channels/log-ch/messages');
      assert.equal(posted[0].body.embeds[0].author.name, 'bulwarkmail/demo');
    } finally {
      await new Promise((r) => botServer.close(r));
      await new Promise((r) => discordServer.close(r));
    }
  });
});
