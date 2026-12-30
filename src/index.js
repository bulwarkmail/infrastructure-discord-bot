require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const { handleEvent } = require('./handlers');
const { startPresence } = require('./presence');

const MAX_SEEN_DELIVERIES = 1000;

function verifySignature(req, secret) {
  const sig = req.get('X-Hub-Signature-256');
  if (!sig || !req.rawBody || !secret) return false;
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(req.rawBody);
  const expected = `sha256=${hmac.digest('hex')}`;
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function createApp(opts = {}) {
  const secret = opts.secret ?? process.env.GITHUB_WEBHOOK_SECRET;
  const onEvent = opts.onEvent ?? handleEvent;
  const seenDeliveries = new Set();

  function rememberDelivery(id) {
    if (!id) return true;
    if (seenDeliveries.has(id)) return false;
    seenDeliveries.add(id);
    if (seenDeliveries.size > MAX_SEEN_DELIVERIES) {
      const oldest = seenDeliveries.values().next().value;
      seenDeliveries.delete(oldest);
    }
    return true;
  }

  const app = express();

  app.use(
    express.json({
      limit: '10mb',
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  app.use((err, _req, res, next) => {
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
      return res.status(400).send('invalid json');
    }
    return next(err);
  });

  app.get('/health', (_req, res) => res.send('ok'));

  app.post('/webhook', async (req, res) => {
    if (!verifySignature(req, secret)) {
      return res.status(401).send('invalid signature');
    }
    const event = req.get('X-GitHub-Event');
    const delivery = req.get('X-GitHub-Delivery');
    if (!rememberDelivery(delivery)) {
      return res.status(202).send('duplicate');
    }
    res.status(202).send('accepted');
    try {
      await onEvent(event, req.body);
    } catch (err) {
      if (delivery) seenDeliveries.delete(delivery);
      console.error(`[${delivery}] handler error for ${event}:`, err);
    }
  });

  return app;
}

if (require.main === module) {
  const PORT = parseInt(process.env.PORT || '3005', 10);
  for (const k of ['DISCORD_BOT_TOKEN', 'DISCORD_LOG_CHANNEL_ID', 'DISCORD_RELEASE_CHANNEL_ID', 'GITHUB_WEBHOOK_SECRET']) {
    if (!process.env[k]) {
      console.error(`missing env var: ${k}`);
      process.exit(1);
    }
  }
  const app = createApp();
  app.listen(PORT, (err) => {
    if (err) throw err;
    console.log(`github-discord-bot listening on :${PORT}`);
  });
  startPresence(process.env.DISCORD_BOT_TOKEN);
}

module.exports = { createApp, verifySignature };
