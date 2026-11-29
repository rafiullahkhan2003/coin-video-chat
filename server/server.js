// Coin Video Chat — random 1v1 video chat server (Tinychat-style).
// Tap "Start Video Chat" and get paired with a random stranger for a private
// 1v1 video call. "Next" ends the call and finds a new random stranger.
// Peer-to-peer media only: the server NEVER receives or stores audio/video.
// It only relays WebRTC signaling messages between a matched pair.
//
// Run:  npm install && node server/server.js   (from the project root)
// Port: 3000 by default, override with PORT env var.
// Owner: set OWNER_CODE env var (default "RK-OWNER"). A client that
// registers with the matching owner code chats free forever (owner: true
// in wallets.json; balance treated as Infinity, never deducted).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const WEB_DIR = path.join(__dirname, '..', 'web');
const WALLETS_FILE = path.join(__dirname, 'wallets.json');
const OWNER_CODE = process.env.OWNER_CODE || 'RK-OWNER';

// ---- Coins ----
const FREE_COINS = 100;      // demo coins a new user starts with
const BUY_COINS = 100;       // demo coins added by "Buy coins"
const COST_PER_MIN = 10;     // each non-owner side pays per minute of call
const TICK_MS = 10_000;      // billing tick (10 seconds)
const COST_PER_TICK = COST_PER_MIN / (60_000 / TICK_MS); // 1.6667

// ---- Wallets (persisted to wallets.json, keyed by client user id) ----
// Entry: { coins: number, owner: boolean, createdAt: string }
// Owners are stored with owner:true and their effective balance is Infinity
// (never deducted). The stored coins number is only a placeholder.
let wallets = {};
try {
  wallets = JSON.parse(fs.readFileSync(WALLETS_FILE, 'utf8'));
  // Normalize older entries (pre-owner) so they always carry owner:false.
  for (const w of Object.values(wallets)) {
    if (typeof w.owner !== 'boolean') w.owner = false;
    if (typeof w.coins !== 'number') w.coins = 0;
  }
  console.log(`[wallets] loaded ${Object.keys(wallets).length} wallet(s)`);
} catch {
  wallets = {};
  console.log('[wallets] no existing file, starting fresh');
}

function saveWallets() {
  fs.writeFileSync(WALLETS_FILE, JSON.stringify(wallets, null, 2));
}

function getWallet(userId) {
  if (!wallets[userId]) {
    wallets[userId] = { coins: FREE_COINS, owner: false, createdAt: new Date().toISOString() };
    saveWallets();
  }
  return wallets[userId];
}

// Effective balance: owners have unlimited coins.
function effectiveBalance(wallet) {
  return wallet.owner ? Infinity : wallet.coins;
}

// ---- In-memory state ----
const clients = new Map();   // ws -> { userId, name, gender, preference, owner, inCall }
const waitingPool = [];      // ws objects waiting for a random match
const calls = new Map();     // callId -> { id, aWs, bWs, timer, startedAt, spentA, spentB }

function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function removeFromPool(ws) {
  const i = waitingPool.indexOf(ws);
  if (i !== -1) waitingPool.splice(i, 1);
}

// ---- Matching ----
// Compatible = the other person's gender matches my preference,
// AND my gender matches the other person's preference.
// preference "women" = wants a female; "anyone" = any gender.
function compatible(a, b) {
  const aWantsB = a.preference === 'anyone' || (a.preference === 'women' && b.gender === 'female');
  const bWantsA = b.preference === 'anyone' || (b.preference === 'women' && a.gender === 'female');
  return aWantsB && bWantsA;
}

function createCall(aWs, bWs) {
  removeFromPool(aWs);
  removeFromPool(bWs);
  const a = clients.get(aWs);
  const b = clients.get(bWs);
  if (!a || !b) return;
  const callId = crypto.randomUUID();
  const call = { id: callId, aWs, bWs, timer: null, startedAt: null, spentA: 0, spentB: 0 };
  calls.set(callId, call);
  a.inCall = callId;
  b.inCall = callId;
  log(`[match] call ${callId}: "${a.name}" (${a.gender}, wants ${a.preference}) <-> "${b.name}" (${b.gender}, wants ${b.preference})`);
  send(aWs, { type: 'call-started', callId, peerName: b.name, peerGender: b.gender, initiator: true });
  send(bWs, { type: 'call-started', callId, peerName: a.name, peerGender: a.gender, initiator: false });
  startBilling(call);
}

function tryMatch() {
  // Repeatedly pair up compatible waiting users, picking a random
  // compatible partner each time. Stops when no compatible pair remains.
  for (;;) {
    // Drop dead/orphaned pool entries first.
    for (const ws of [...waitingPool]) {
      const c = clients.get(ws);
      if (!c || ws.readyState !== 1 || c.inCall) removeFromPool(ws);
    }
    let paired = false;
    for (const ws of [...waitingPool]) {
      const me = clients.get(ws);
      if (!me || me.inCall) continue;
      const partners = waitingPool.filter((other) => {
        if (other === ws) return false;
        const o = clients.get(other);
        return o && !o.inCall && compatible(me, o);
      });
      if (partners.length > 0) {
        const partner = partners[Math.floor(Math.random() * partners.length)];
        createCall(ws, partner);
        paired = true;
        break; // pool changed — rescan from the top
      }
    }
    if (!paired) return;
  }
}

// ---- Billing ----
// Every 10s each non-owner side pays 10 coins/min. Owners never pay.
// If either non-owner side hits 0 coins, the call ends.
function startBilling(call) {
  call.startedAt = Date.now();
  call.timer = setInterval(() => {
    const a = clients.get(call.aWs);
    const b = clients.get(call.bWs);
    if (!a || !b) { endCall(call, 'peer-left'); return; }
    const wa = getWallet(a.userId);
    const wb = getWallet(b.userId);
    let outOfCoins = false;
    for (const side of [
      { wallet: wa, key: 'spentA' },
      { wallet: wb, key: 'spentB' },
    ]) {
      const w = side.wallet;
      if (!w.owner) {
        w.coins = Math.max(0, Math.round((w.coins - COST_PER_TICK) * 100) / 100);
        call[side.key] = Math.round(((call[side.key] || 0) + COST_PER_TICK) * 100) / 100;
      }
      if (effectiveBalance(w) <= 0) outOfCoins = true;
    }
    saveWallets();
    send(call.aWs, { type: 'balance', coins: wa.coins, owner: !!wa.owner, spentThisCall: call.spentA });
    send(call.bWs, { type: 'balance', coins: wb.coins, owner: !!wb.owner, spentThisCall: call.spentB });
    log(`[coins] call ${call.id}: A ${a.userId} balance ${wa.owner ? 'FREE (owner)' : wa.coins}, B ${b.userId} balance ${wb.owner ? 'FREE (owner)' : wb.coins}`);
    if (outOfCoins) {
      log(`[coins] call ${call.id}: out of coins — ending call`);
      endCall(call, 'coins-finished');
    }
  }, TICK_MS);
}

function endCall(call, reason, requeueWs) {
  if (call.timer) clearInterval(call.timer);
  calls.delete(call.id);
  const peers = [call.aWs, call.bWs];
  for (const ws of peers) {
    const c = clients.get(ws);
    if (c) c.inCall = null;
  }
  log(`[call-end] ${call.id} reason=${reason}`);
  for (const ws of peers) {
    if (ws === requeueWs) {
      // This user pressed Next: straight back into the waiting pool.
      if (clients.get(ws) && ws.readyState === 1) {
        if (!waitingPool.includes(ws)) waitingPool.push(ws);
        send(ws, { type: 'searching' });
      }
    } else {
      send(ws, { type: 'call-ended', reason });
    }
  }
  if (requeueWs) tryMatch();
}

// ---- Static file serving (web/) ----
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(req.url.split('?')[0]);
  let filePath = path.join(WEB_DIR, urlPath === '/' ? 'index.html' : urlPath);
  // Block path traversal outside web/
  if (!filePath.startsWith(WEB_DIR)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return send(ws, { type: 'error', message: 'Invalid message' }); }
    const me = clients.get(ws);

    switch (msg.type) {
      case 'register': {
        const userId = msg.userId || crypto.randomUUID();
        const name = String(msg.name || 'Stranger').slice(0, 40);
        const gender = msg.gender === 'female' ? 'female' : 'male';
        const preference = msg.preference === 'women' ? 'women' : 'anyone';
        const wallet = getWallet(userId);
        let owner = !!wallet.owner;
        if (msg.ownerCode && String(msg.ownerCode) === OWNER_CODE) {
          owner = true;
          wallet.owner = true;
          saveWallets();
        }
        const prevInCall = me ? me.inCall : null;
        clients.set(ws, { userId, name, gender, preference, owner, inCall: prevInCall });
        log(`[connect] "${name}" (${gender}, wants ${preference}) id=${userId} ${owner ? 'OWNER — free' : `balance=${wallet.coins}`}`);
        send(ws, { type: 'registered', userId, name, gender, preference, owner, coins: wallet.coins });
        break;
      }

      case 'start-search': {
        if (!me || me.inCall) break;
        if (!waitingPool.includes(ws)) waitingPool.push(ws);
        log(`[search] "${me.name}" joined the pool (${waitingPool.length} waiting)`);
        send(ws, { type: 'searching' });
        tryMatch();
        break;
      }

      case 'cancel-search': {
        removeFromPool(ws);
        send(ws, { type: 'search-cancelled' });
        break;
      }

      case 'next': {
        if (!me || !me.inCall) break;
        const call = calls.get(me.inCall);
        if (!call) break;
        log(`[next] "${me.name}" skipped to the next stranger`);
        endCall(call, 'peer-next', ws);
        break;
      }

      case 'signal': {
        if (!me || !me.inCall) break;
        const call = calls.get(me.inCall);
        if (!call) break;
        const peerWs = call.aWs === ws ? call.bWs : call.aWs;
        send(peerWs, { type: 'signal', payload: msg.payload });
        break;
      }

      case 'end-call': {
        if (!me || !me.inCall) break;
        const call = calls.get(me.inCall);
        if (call) endCall(call, 'ended');
        break;
      }

      case 'buy-coins': {
        if (!me) break;
        const wallet = getWallet(me.userId);
        wallet.coins = Math.round((wallet.coins + BUY_COINS) * 100) / 100;
        saveWallets();
        log(`[coins] "${me.name}" bought ${BUY_COINS} demo coins (balance ${wallet.coins})`);
        send(ws, { type: 'balance', coins: wallet.coins, owner: !!wallet.owner, demoPurchase: true });
        break;
      }

      default:
        send(ws, { type: 'error', message: `Unknown message type: ${msg.type}` });
    }
  });

  ws.on('close', () => {
    const me = clients.get(ws);
    if (!me) return;
    log(`[disconnect] "${me.name}"`);
    removeFromPool(ws);
    if (me.inCall) {
      const call = calls.get(me.inCall);
      if (call) endCall(call, 'peer-left');
    }
    clients.delete(ws);
  });

  ws.on('error', (err) => log('[ws error]', err.message));
});

server.listen(PORT, () => {
  console.log(`Coin Video Chat server running at http://localhost:${PORT}`);
  console.log(`Open http://localhost:${PORT} in two browser tabs to test (Start Video Chat on both).`);
});
