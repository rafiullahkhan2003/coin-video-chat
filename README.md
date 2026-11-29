# Coin Video Chat — Random 1v1 video chat (Tinychat-style)

A random 1v1 video chat platform. Tap **Start Video Chat** and you are instantly
paired with a random stranger for a private 1v1 video call. **Next** ends the
call and pairs you with a new random stranger. You can choose who you want to
meet (women, or anyone). Video is peer-to-peer (WebRTC) — the server only does
signaling, random matching and coin billing. No fake users: a match only happens
between two real people who are online right now.

## Coins

- New users start with **100 free demo coins** (persisted in `server/wallets.json`,
  keyed by a user id stored in the browser's localStorage).
- Chatting costs **10 coins / minute from EACH side** (both people pay while in a
  call), billed every 10 seconds (~1.67 coins per tick).
- **Buy 100 coins (demo)** adds 100 coins — clearly a demo. No real payment
  gateway is included; that is a later step.
- If either side runs out of coins, the call ends with an "Out of coins" message.

## Owner (free coins)

The owner chats free forever. On the home screen there is a small
**Owner code** field. Enter the owner code once and that user is marked as
owner in `server/wallets.json` (`owner: true`); the owner's balance is treated
as unlimited in code and is never deducted, and the UI shows **👑 FREE**.

- Default owner code: **`RK-OWNER`**
- Change it with the `OWNER_CODE` environment variable:
  `OWNER_CODE=MySecret node server/server.js`
- The owner code is never shown in the UI by default (it is a masked password
  field). Change the default before opening the app to the public.

## Matching

- Each user sets **I am** (Male / Female) and **I want to meet** (Women / Anyone).
- A pair is compatible only if each person's preference matches the other's
  gender (a man wanting women pairs with a woman who wants anyone — or men).
- Pairing is **random** among compatible waiting users (not first-in-first-out).
- **Next**: ends the current call and immediately puts you back in the waiting
  pool for a new random stranger. The other side is told the stranger left and
  is offered Next too.
- If nobody else is online, the matching screen honestly says it is waiting.

## What is inside

```
coin-video-chat/
├── server/
│   ├── server.js      # Node.js server: static files + WebSocket signaling + random matching + coins
│   └── wallets.json   # created on first run — coin balances + owner flags, keyed by user id
├── web/
│   ├── index.html     # mobile-first UI (home / searching / call)
│   ├── app.js         # plain JS client (WebRTC + WebSocket)
│   └── style.css
├── package.json
└── test-ws.js         # automated end-to-end test (no camera needed)
```

Only dependency: `ws` (WebSocket). No framework, no build step.

## How to run

```bash
cd coin-video-chat
npm install
node server/server.js
```

Open http://localhost:3000 — the server runs on port **3000** by default.
Change it with the `PORT` env var: `PORT=8080 node server/server.js`.
Set the owner code with `OWNER_CODE`: `OWNER_CODE=MySecret node server/server.js`.

## How to test with two browser tabs (same machine)

1. Start the server (above).
2. Open **http://localhost:3000** in two tabs (or two browsers).
3. **Tab 1:** enter a name, pick **I am: Male**, **I want to meet: Women**,
   then tap **Start Video Chat**.
4. **Tab 2:** enter a name, pick **I am: Female**, **I want to meet: Anyone**,
   then tap **Start Video Chat**.
5. Both tabs connect peer-to-peer — allow camera + microphone in both.
6. Watch both coin balances drop every 10 seconds (~1.67 coins each).
7. Tap **Next** on one tab: that tab immediately looks for a new stranger,
   the other tab is told the stranger left and can tap Next too.
8. **End** any time. If a side runs out of coins, the call ends automatically
   with an "Out of coins" message.

To test on two phones, run the server on a machine reachable on the same Wi-Fi
(or deploy it). The web client derives the WebSocket URL from the page address,
so no code change is needed.

Owner test: on one tab, enter `RK-OWNER` in the Owner code field before tapping
Start. That tab shows **👑 FREE** and its balance never drops.

## Automated test (no camera needed)

```bash
node test-ws.js
```

Simulates several users over WebSocket: a male/female match with billing on both
sides, an incompatible pair that must NOT match, an owner who never loses coins
(including the persisted `owner: true` flag in wallets.json), a wrong owner code,
and Next re-queueing + re-matching with a new stranger. Prints PASS/FAIL.

## Honest limits

- **Server must be running and reachable** for two phones to connect. Localhost only
  works on the same machine / same Wi-Fi (deploy it for public use).
- **Real payments are NOT included** — "Buy coins" is a demo button.
- **STUN only, no TURN server.** Google's public STUN server is used. On most home
  Wi-Fi/mobile networks this works, but some strict corporate/symmetric NATs will fail
  to connect video. Adding a TURN server (e.g. coturn) fixes that.
- **No moderation, reporting or blocking yet.** Anyone who knows the URL can join.
  Add auth/moderation before opening it to the public.
- Camera/mic require a secure context: `localhost` works, but a deployed site needs
  `https://` (and `wss://` for the socket) or browsers will block `getUserMedia`.
