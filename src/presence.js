const WebSocket = require('ws');

const DEFAULT_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

function startPresence(token, opts = {}) {
  const gatewayUrl = opts.gatewayUrl || process.env.DISCORD_GATEWAY_URL || DEFAULT_GATEWAY_URL;
  const reconnectBaseMs = opts.reconnectBaseMs ?? 5000;
  const maxReconnectMs = opts.maxReconnectMs ?? 60_000;

  let ws = null;
  let jitterTimer = null;
  let heartbeatTimer = null;
  let reconnectTimer = null;
  let lastSeq = null;
  let ackPending = false;
  let stopped = false;
  let attempt = 0;

  function clearHeartbeatTimers() {
    if (jitterTimer) {
      clearTimeout(jitterTimer);
      jitterTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function sendHeartbeat(socket) {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ op: 1, d: lastSeq }));
    }
  }

  function beat(socket) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (ackPending) {
      console.warn('[gateway] missed heartbeat ACK, reconnecting');
      clearHeartbeatTimers();
      try { socket.terminate(); } catch {}
      return;
    }
    ackPending = true;
    sendHeartbeat(socket);
  }

  function connect() {
    if (stopped) return;
    clearHeartbeatTimers();
    ackPending = false;
    const socket = new WebSocket(gatewayUrl);
    ws = socket;

    socket.on('open', () => console.log('[gateway] socket open'));

    socket.on('message', (raw) => {
      if (socket !== ws) return;
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.s != null) lastSeq = msg.s;

      if (msg.op === 10) {
        clearHeartbeatTimers();
        ackPending = false;
        const interval = Number(msg.d?.heartbeat_interval);
        if (Number.isFinite(interval) && interval > 0) {
          jitterTimer = setTimeout(() => {
            jitterTimer = null;
            // From the first beat on, so its answer has a whole interval to arrive.
            heartbeatTimer = setInterval(() => beat(socket), interval);
            beat(socket);
          }, Math.floor(interval * Math.random()));
        }
        socket.send(
          JSON.stringify({
            op: 2,
            d: {
              token,
              intents: 0,
              properties: {
                os: 'linux',
                browser: 'github-discord-bot',
                device: 'github-discord-bot',
              },
              presence: { status: 'online', activities: [], afk: false },
            },
          })
        );
      } else if (msg.op === 1) {
        sendHeartbeat(socket);
      } else if (msg.op === 11) {
        ackPending = false;
      } else if (msg.op === 0 && msg.t === 'READY') {
        attempt = 0;
        console.log('[gateway] ready, presence online');
      } else if (msg.op === 7 || msg.op === 9) {
        try { socket.close(); } catch {}
      }
    });

    socket.on('close', (code) => {
      if (socket !== ws) return;
      clearHeartbeatTimers();
      if (stopped) return;
      if (FATAL_CLOSE_CODES.has(code)) {
        console.error(`[gateway] fatal close code=${code}, not reconnecting (check DISCORD_BOT_TOKEN and intents)`);
        stopped = true;
        return;
      }
      const delayMs = Math.min(reconnectBaseMs * 2 ** attempt, maxReconnectMs);
      attempt++;
      console.log(`[gateway] closed code=${code}, reconnecting in ${delayMs}ms`);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delayMs);
    });

    socket.on('error', (err) => console.error('[gateway] error:', err.message));
  }

  connect();

  return {
    stop() {
      stopped = true;
      clearHeartbeatTimers();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        try { ws.terminate(); } catch {}
        ws = null;
      }
    },
  };
}

module.exports = { startPresence, FATAL_CLOSE_CODES };
