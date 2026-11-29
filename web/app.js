// Coin Video Chat — random 1v1 video chat client (Tinychat-style, plain JS, no build step).
// ---------------------------------------------------------------------------
// SERVER_URL is derived from where the page itself was loaded, so the
// same build works on localhost and on any deployed https host.
// (use wss:// for https sites, ws:// for plain http / localhost)
const SERVER_URL = (window.location.protocol === "https:" ? "wss://" : "ws://") + window.location.host;

const ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];

// ---- State ----
let ws = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let myUserId = localStorage.getItem('cvc_userId') || '';
let myName = localStorage.getItem('cvc_name') || '';
let myGender = localStorage.getItem('cvc_gender') || 'male';
let myPreference = localStorage.getItem('cvc_preference') || 'women';
let myOwnerCode = localStorage.getItem('cvc_ownerCode') || '';
let myCoins = 0;
let isOwner = false;
let offerNext = false; // after a stranger leaves, Start becomes "Next"
let currentCallId = null;
let peerConnection = null;
let localStream = null;
let callStartTs = 0;
let callTimerInt = null;
let isMuted = false;
let camOff = false;

// ---- DOM helpers ----
const $ = (id) => document.getElementById(id);
const statusEl = $('status');
function setStatus(msg, kind) {
  statusEl.textContent = msg;
  statusEl.className = 'status' + (kind ? ' ' + kind : '');
}
function showScreen(id) {
  for (const s of ['screen-home', 'screen-searching', 'screen-call']) {
    $(s).classList.add('hidden');
  }
  $(id).classList.remove('hidden');
}
function setCoins(n, owner) {
  myCoins = n;
  isOwner = !!owner;
  if (isOwner) {
    $('wallet').innerHTML = '👑 <b>FREE</b>';
    $('callBalance').textContent = '👑 FREE';
  } else {
    $('wallet').innerHTML = 'Balance: <b>' + Math.floor(n) + '</b> coins';
    $('callBalance').textContent = Math.floor(n);
  }
}
function setStartButton() {
  $('btnStart').textContent = offerNext ? '➡️ Next — meet someone new' : '▶ Start Video Chat';
}

// ---- Segmented selectors (gender / preference) ----
function initSeg(rowId, attr, value, onPick) {
  const row = $(rowId);
  row.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('selected', btn.dataset[attr] === value);
    btn.onclick = () => {
      row.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('selected'));
      btn.classList.add('selected');
      onPick(btn.dataset[attr]);
    };
  });
}
initSeg('genderRow', 'gender', myGender, (v) => {
  myGender = v;
  localStorage.setItem('cvc_gender', v);
});
initSeg('prefRow', 'pref', myPreference, (v) => {
  myPreference = v;
  localStorage.setItem('cvc_preference', v);
});

// ---- WebSocket ----
function connect() {
  setStatus('Connecting to server…');
  ws = new WebSocket(SERVER_URL);

  ws.onopen = () => {
    reconnectAttempts = 0;
    setStatus('Connected to server.', 'ok');
    if (myUserId && myName) register();
  };

  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleServerMessage(msg);
  };

  ws.onclose = () => {
    if (currentCallId) {
      endCallCleanup();
      showScreen('screen-home');
      setStatus('Connection lost. Reconnecting…', 'err');
    } else {
      setStatus('Connection lost. Reconnecting…', 'err');
    }
    scheduleReconnect();
  };

  ws.onerror = () => {
    setStatus('Could not reach the server. Is it running at ' + SERVER_URL + '?', 'err');
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectAttempts++;
  const delay = Math.min(2000 * reconnectAttempts, 10000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function register() {
  send({
    type: 'register',
    userId: myUserId || undefined,
    name: myName,
    gender: myGender,
    preference: myPreference,
    ownerCode: myOwnerCode || undefined,
  });
}

// ---- Server messages ----
function handleServerMessage(msg) {
  switch (msg.type) {
    case 'registered':
      myUserId = msg.userId;
      localStorage.setItem('cvc_userId', myUserId);
      setCoins(msg.coins, msg.owner);
      $('wallet').classList.remove('hidden');
      setStatus(
        msg.owner
          ? `Signed in as ${msg.name} — 👑 Owner, chatting is FREE for you.`
          : `Signed in as ${msg.name}. Balance: ${Math.floor(msg.coins)} coins.`,
        'ok'
      );
      break;

    case 'balance':
      setCoins(msg.coins, msg.owner);
      if (msg.demoPurchase) setStatus(`+100 demo coins added. Balance: ${Math.floor(msg.coins)}.`, 'ok');
      break;

    case 'searching':
      showScreen('screen-searching');
      $('searchStatus').textContent = '';
      break;

    case 'search-cancelled':
      offerNext = false;
      setStartButton();
      showScreen('screen-home');
      break;

    case 'call-started':
      currentCallId = msg.callId;
      startCall(msg.peerName, msg.initiator);
      break;

    case 'call-ended': {
      const reasonText = {
        'ended': 'Call ended.',
        'peer-left': 'The stranger left the chat.',
        'peer-next': 'The stranger skipped to someone else.',
        'coins-finished': 'Out of coins — the call ended.',
      }[msg.reason] || 'Call ended.';
      endCallCleanup();
      offerNext = (msg.reason === 'peer-left' || msg.reason === 'peer-next');
      setStartButton();
      showScreen('screen-home');
      setStatus(
        reasonText + (offerNext ? ' Tap Next to meet someone new.' : ''),
        msg.reason === 'coins-finished' ? 'err' : 'ok'
      );
      if (msg.reason === 'coins-finished') {
        setStatus('Out of coins — the call ended. Buy 100 demo coins to chat again.', 'err');
      }
      break;
    }

    case 'signal':
      handleSignal(msg.payload);
      break;

    case 'error':
      setStatus('Error: ' + msg.message, 'err');
      break;
  }
}

// ---- WebRTC ----
async function startCall(peerName, initiator) {
  $('remoteName').textContent = '📹 ' + peerName;
  $('callHint').textContent = 'Requesting camera & microphone…';
  showScreen('screen-call');

  try {
    localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  } catch (err) {
    $('callHint').textContent = 'Camera/mic access denied. Please allow camera & microphone and try again.';
    setStatus('Camera/mic permission denied.', 'err');
    send({ type: 'end-call' });
    return;
  }
  $('localVideo').srcObject = localStream;

  peerConnection = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  localStream.getTracks().forEach((t) => peerConnection.addTrack(t, localStream));
  peerConnection.ontrack = (ev) => {
    $('remoteVideo').srcObject = ev.streams[0];
    $('callHint').textContent = 'Connected — enjoy your chat!';
  };
  peerConnection.onicecandidate = (ev) => {
    if (ev.candidate) send({ type: 'signal', payload: { candidate: ev.candidate } });
  };
  peerConnection.onconnectionstatechange = () => {
    if (peerConnection.connectionState === 'failed' || peerConnection.connectionState === 'disconnected') {
      $('callHint').textContent = 'Video connection problem — the other side may be behind a strict network (STUN only, no TURN).';
    }
  };

  if (initiator) {
    try {
      const offer = await peerConnection.createOffer();
      await peerConnection.setLocalDescription(offer);
      send({ type: 'signal', payload: { offer } });
    } catch (err) {
      $('callHint').textContent = 'Could not start video: ' + err.message;
    }
  }

  callStartTs = Date.now();
  callTimerInt = setInterval(() => {
    const s = Math.floor((Date.now() - callStartTs) / 1000);
    $('callTimer').textContent =
      String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }, 1000);
}

async function handleSignal(payload) {
  if (!peerConnection) return;
  try {
    if (payload.offer) {
      await peerConnection.setRemoteDescription(new RTCSessionDescription(payload.offer));
      const answer = await peerConnection.createAnswer();
      await peerConnection.setLocalDescription(answer);
      send({ type: 'signal', payload: { answer } });
    } else if (payload.answer) {
      await peerConnection.setRemoteDescription(new RTCSessionDescription(payload.answer));
    } else if (payload.candidate) {
      await peerConnection.addIceCandidate(new RTCIceCandidate(payload.candidate));
    }
  } catch (err) {
    console.error('signal error', err);
  }
}

function endCallCleanup() {
  if (callTimerInt) { clearInterval(callTimerInt); callTimerInt = null; }
  if (peerConnection) { peerConnection.close(); peerConnection = null; }
  if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
  $('remoteVideo').srcObject = null;
  $('localVideo').srcObject = null;
  currentCallId = null;
  isMuted = false; camOff = false;
  $('btnMute').textContent = '🎙️ Mute';
  $('btnMute').classList.remove('off');
  $('btnCam').textContent = '📷 Camera off';
  $('btnCam').classList.remove('off');
}

// ---- UI wiring ----
$('btnStart').onclick = () => {
  const name = $('displayName').value.trim();
  if (!name) { setStatus('Please enter your display name first.', 'err'); $('displayName').focus(); return; }
  if (!isOwner && myCoins < 10 && myUserId) {
    setStatus('You need at least 10 coins for 1 minute. Buy 100 demo coins first.', 'err');
    return;
  }
  myName = name;
  myOwnerCode = $('ownerCode').value.trim();
  localStorage.setItem('cvc_name', myName);
  localStorage.setItem('cvc_gender', myGender);
  localStorage.setItem('cvc_preference', myPreference);
  localStorage.setItem('cvc_ownerCode', myOwnerCode);
  offerNext = false;
  setStartButton();
  if (ws && ws.readyState === WebSocket.OPEN) {
    register();
    send({ type: 'start-search' });
    showScreen('screen-searching');
  } else {
    setStatus('Still connecting… please wait a moment and tap again.', 'err');
  }
};

$('btnBuyCoins').onclick = () => {
  if (isOwner) { setStatus("You're the owner — chatting is already FREE for you. 👑", 'ok'); return; }
  if (!myUserId) { setStatus('Tap Start Video Chat first, then buy coins.', 'err'); return; }
  send({ type: 'buy-coins' });
};

$('btnCancelSearch').onclick = () => {
  send({ type: 'cancel-search' });
  offerNext = false;
  setStartButton();
  showScreen('screen-home');
};

$('btnNext').onclick = () => {
  send({ type: 'next' });
  endCallCleanup();
  showScreen('screen-searching');
  $('searchStatus').textContent = 'Finding someone new…';
};

$('btnEndCall').onclick = () => {
  send({ type: 'end-call' });
  endCallCleanup();
  offerNext = false;
  setStartButton();
  showScreen('screen-home');
};

$('btnMute').onclick = () => {
  if (!localStream) return;
  isMuted = !isMuted;
  localStream.getAudioTracks().forEach((t) => (t.enabled = !isMuted));
  $('btnMute').textContent = isMuted ? '🔇 Unmute' : '🎙️ Mute';
  $('btnMute').classList.toggle('off', isMuted);
};
$('btnCam').onclick = () => {
  if (!localStream) return;
  camOff = !camOff;
  localStream.getVideoTracks().forEach((t) => (t.enabled = !camOff));
  $('btnCam').textContent = camOff ? '📷 Camera on' : '📷 Camera off';
  $('btnCam').classList.toggle('off', camOff);
};

// Restore saved values on load.
if (myName) $('displayName').value = myName;
if (myOwnerCode) $('ownerCode').value = myOwnerCode;
setStartButton();

connect();
