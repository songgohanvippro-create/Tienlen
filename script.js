// =====================================================
// TIẾN LÊN MIỀN NAM ONLINE - MAIN LOGIC
// =====================================================
import {
  auth, db,
  createUserWithEmailAndPassword, signInWithEmailAndPassword,
  signOut, onAuthStateChanged, sendPasswordResetEmail, updateProfile,
  ref, set, get, update, push, remove, onValue, off, onDisconnect,
  runTransaction, serverTimestamp, query, orderByChild, limitToLast
} from "./firebase.js";

// ==================== STATE ====================
const State = {
  user: null,
  profile: null,
  currentRoomId: null,
  currentRoom: null,
  isHost: false,
  isReady: false,
  myHand: [],
  selectedCards: new Set(),
  myTurn: false,
  currentPlay: null,   // { cards, owner, type }
  passedPlayers: new Set(),
  roomListeners: [],
  gameUnsub: null,
  soundOn: true,
  shopItems: []
};

// ==================== UTILS ====================
const $ = id => document.getElementById(id);
const show = el => el.classList.remove("hidden");
const hide = el => el.classList.add("hidden");
const sleep = ms => new Promise(r => setTimeout(r, ms));

function toast(msg, type = "") {
  const c = $("toast-container");
  const t = document.createElement("div");
  t.className = "toast " + type;
  t.textContent = msg;
  c.appendChild(t);
  setTimeout(() => t.remove(), 3000);
}

function genRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}
function genPlayerId() {
  return "P" + Math.random().toString(36).substring(2, 8).toUpperCase();
}
function uid() { return State.user ? State.user.uid : null; }

function playSound(name) {
  if (!State.soundOn) return;
  const map = { play: $("sfxPlay") };
  if (map[name]) { try { map[name].currentTime = 0; map[name].play(); } catch(e){} }
}

// ==================== AUTH UI ====================
document.querySelectorAll(".auth-tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".auth-tab").forEach(t => t.classList.remove("active"));
    document.querySelectorAll(".auth-form").forEach(f => f.classList.remove("active"));
    tab.classList.add("active");
    $(tab.dataset.tab === "login" ? "loginForm" : "registerForm").classList.add("active");
  });
});

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("loginEmail").value.trim();
  const pass = $("loginPassword").value;
  try {
    await signInWithEmailAndPassword(auth, email, pass);
    toast("Đăng nhập thành công!", "success");
  } catch (err) {
    toast("Lỗi: " + err.message, "error");
  }
});

$("registerForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const nick = $("regNickname").value.trim();
  const email = $("regEmail").value.trim();
  const pass = $("regPassword").value;
  if (nick.length < 2) return toast("Nickname quá ngắn", "error");
  try {
    const cred = await createUserWithEmailAndPassword(auth, email, pass);
    await updateProfile(cred.user, { displayName: nick });
    // Tạo profile trên DB
    await set(ref(db, `users/${cred.user.uid}/profile`), {
      nickname: nick,
      avatar: `https://api.dicebear.com/7.x/adventurer/svg?seed=${cred.user.uid}`,
      playerId: genPlayerId(),
      level: 1,
      createdAt: serverTimestamp(),
      coins: 10000,
      online: true
    });
    await set(ref(db, `users/${cred.user.uid}/stats`), {
      totalGames: 0, wins: 0, losses: 0, winRate: 0, rankPoints: 0
    });
    await push(ref(db, `users/${cred.user.uid}/coinHistory`), {
      type: "signup_bonus", amount: 10000, time: serverTimestamp(),
      note: "Thưởng đăng ký"
    });
    toast("Đăng ký thành công! Bạn nhận 10,000 coin 🎉", "success");
  } catch (err) {
    toast("Lỗi: " + err.message, "error");
  }
});

$("forgotPasswordBtn").addEventListener("click", async () => {
  const email = $("loginEmail").value.trim();
  if (!email) return toast("Vui lòng nhập email", "error");
  try {
    await sendPasswordResetEmail(auth, email);
    toast("Đã gửi email đặt lại mật khẩu", "success");
  } catch (err) { toast("Lỗi: " + err.message, "error"); }
});

$("logoutBtn").addEventListener("click", async () => {
  if (State.currentRoomId) await leaveRoom();
  await signOut(auth);
});

// ==================== AUTH STATE ====================
onAuthStateChanged(auth, async (user) => {
  hide($("loading"));
  if (user) {
    State.user = user;
    show($("appScreen"));
    hide($("authScreen"));
    await loadUserProfile(user.uid);
    setupOnlineStatus(user.uid);
    setupLobbyListeners();
    loadShopItems();
  } else {
    State.user = null;
    State.profile = null;
    show($("authScreen"));
    hide($("appScreen"));
    teardownRoomListeners();
  }
});

async function loadUserProfile(uid) {
  const snap = await get(ref(db, `users/${uid}`));
  if (!snap.exists()) return;
  const data = snap.val();
  State.profile = data.profile || {};
  State.profile.stats = data.stats || {};

  const av = State.profile.avatar || `https://api.dicebear.com/7.x/adventurer/svg?seed=${uid}`;
  $("topAvatar").src = av;
  $("topNickname").textContent = State.profile.nickname || "Player";
  $("lobbyNickname").textContent = State.profile.nickname || "Player";

  // Listener realtime coins
  onValue(ref(db, `users/${uid}/profile/coins`), s => {
    $("topCoins").textContent = (s.val() || 0).toLocaleString("vi-VN");
    if (State.profile) State.profile.coins = s.val() || 0;
  });
}

function setupOnlineStatus(uid) {
  const onlineRef = ref(db, `users/${uid}/profile/online`);
  set(onlineRef, true);
  onDisconnect(onlineRef).set(false);
  onDisconnect(ref(db, `users/${uid}/profile/currentRoom`)).set(null);
}

// ==================== SOUND TOGGLE ====================
$("soundToggle").addEventListener("click", () => {
  State.soundOn = !State.soundOn;
  $("soundToggle").textContent = State.soundOn ? "🔊" : "🔇";
});

// ==================== LOBBY LISTENERS ====================
let lobbyRoomUnsub = null;
let lobbyFriendsUnsub = null;
let lobbyLeaderUnsub = null;

function setupLobbyListeners() {
  // Rooms
  if (lobbyRoomUnsub) lobbyRoomUnsub();
  const roomsRef = ref(db, "rooms");
  lobbyRoomUnsub = onValue(roomsRef, snap => {
    const container = $("roomList");
    container.innerHTML = "";
    if (!snap.exists()) {
      container.innerHTML = '<div class="empty-text">Chưa có phòng nào. Hãy tạo phòng mới!</div>';
      return;
    }
    const rooms = snap.val();
    Object.entries(rooms).forEach(([id, r]) => {
      if (!r.settings) return;
      if (r.gameState && r.gameState.status === "playing") return; // ẩn phòng đang chơi
      const playerCount = r.players ? Object.keys(r.players).length : 0;
      if (playerCount >= r.settings.maxPlayers) return;

      const div = document.createElement("div");
      div.className = "room-item";
      div.innerHTML = `
        <div class="room-info">
          <strong>${r.settings.name || "Phòng"}</strong>
          <small>${playerCount}/${r.settings.maxPlayers} người • ${r.settings.isPrivate ? "Riêng tư" : "Công khai"} • Cược: ${r.settings.bet || 0}</small>
        </div>
        <button class="join-room-btn" data-id="${id}">Tham gia</button>
      `;
      div.querySelector(".join-room-btn").onclick = () => joinRoom(id, r);
      container.appendChild(div);
    });
    if (!container.children.length) {
      container.innerHTML = '<div class="empty-text">Chưa có phòng nào. Hãy tạo phòng mới!</div>';
    }
  });

  // Friends
  if (lobbyFriendsUnsub) lobbyFriendsUnsub();
  const uid = State.user.uid;
  const friendsRef = ref(db, `users/${uid}/friends`);
  lobbyFriendsUnsub = onValue(friendsRef, async snap => {
    const container = $("friendsList");
    container.innerHTML = "";
    if (!snap.exists()) {
      container.innerHTML = '<div class="empty-text">Chưa có bạn bè. Thêm bạn ngay!</div>';
      return;
    }
    const friendIds = Object.keys(snap.val());
    for (const fid of friendIds) {
      const fSnap = await get(ref(db, `users/${fid}/profile`));
      if (!fSnap.exists()) continue;
      const f = fSnap.val();
      const div = document.createElement("div");
      div.className = "friend-item";
      div.innerHTML = `
        <div>
          <span class="${f.online ? "online-dot" : "offline-dot"}"></span>
          <strong>${f.nickname || "Player"}</strong>
        </div>
        <button class="btn-outline small" data-uid="${fid}">Mời</button>
      `;
      div.querySelector("button").onclick = () => inviteFriendToRoom(fid);
      container.appendChild(div);
    }
  });

  // Leaderboard (top 10 theo rankPoints)
  if (lobbyLeaderUnsub) lobbyLeaderUnsub();
  const lbRef = query(ref(db, "users"), orderByChild("stats/rankPoints"), limitToLast(10));
  lobbyLeaderUnsub = onValue(lbRef, snap => {
    const container = $("leaderboardList");
    container.innerHTML = "";
    if (!snap.exists()) { container.innerHTML = '<div class="empty-text">Chưa có dữ liệu</div>'; return; }
    const arr = [];
    snap.forEach(c => {
      const p = c.child("profile").val() || {};
      const s = c.child("stats").val() || {};
      arr.push({ nickname: p.nickname, points: s.rankPoints || 0 });
    });
    arr.sort((a,b) => b.points - a.points).forEach((p, i) => {
      const div = document.createElement("div");
      div.className = "lb-item";
      div.innerHTML = `<span>#${i+1} ${p.nickname}</span><strong>${p.points} pts</strong>`;
      container.appendChild(div);
    });
  });
}

// ==================== CREATE / JOIN ROOM ====================
$("createRoomBtn").addEventListener("click", () => openCreateRoomModal());

function openCreateRoomModal() {
  const modal = $("modalContent");
  modal.innerHTML = `
    <h3>Tạo phòng mới</h3>
    <label>Tên phòng</label>
    <input id="mRoomName" value="Phòng của ${State.profile.nickname}" maxlength="30">
    <label>Số người chơi</label>
    <select id="mMaxPlayers">
      <option value="2">2 người</option>
      <option value="3">3 người</option>
      <option value="4" selected>4 người</option>
    </select>
    <label>Mức cược (coin)</label>
    <input id="mBet" type="number" value="100" min="0" step="100">
    <label>Loại phòng</label>
    <select id="mPrivate">
      <option value="false">Công khai</option>
      <option value="true">Riêng tư</option>
    </select>
    <label>Mật khẩu (nếu riêng tư)</label>
    <input id="mPassword" type="text" placeholder="Tùy chọn" maxlength="10">
    <div class="modal-actions">
      <button class="btn-outline" onclick="closeModal()">Hủy</button>
      <button class="btn-gold" id="mCreateConfirm">Tạo</button>
    </div>
  `;
  show($("modalOverlay"));
  $("mCreateConfirm").onclick = async () => {
    const name = $("mRoomName").value.trim() || "Phòng";
    const maxPlayers = parseInt($("mMaxPlayers").value);
    const bet = Math.max(0, parseInt($("mBet").value) || 0);
    const isPrivate = $("mPrivate").value === "true";
    const password = $("mPassword").value.trim();
    await createRoom({ name, maxPlayers, bet, isPrivate, password });
    closeModal();
  };
}

async function createRoom(opts) {
  const uid = State.user.uid;
  const code = genRoomCode();
  const roomRef = push(ref(db, "rooms"));
  const roomId = roomRef.key;
  const player = {
    uid,
    nickname: State.profile.nickname,
    avatar: State.profile.avatar,
    ready: true,
    isHost: true,
    coins: State.profile.coins
  };
  const roomData = {
    settings: {
      name: opts.name,
      code,
      maxPlayers: opts.maxPlayers,
      bet: opts.bet,
      isPrivate: opts.isPrivate,
      password: opts.isPrivate ? opts.password : "",
      hostId: uid,
      createdAt: serverTimestamp(),
      allowSpectators: false,
      locked: false
    },
    players: { [uid]: player },
    gameState: { status: "waiting", turnIndex: 0, played: null, passCount: 0 },
    chat: {}
  };
  await set(ref(db, `rooms/${roomId}`), roomData);
  await set(ref(db, `roomCodes/${code}`), roomId);
  await update(ref(db, `users/${uid}/profile`), { currentRoom: roomId });
  await enterRoom(roomId);
}

$("joinByCodeBtn").addEventListener("click", () => {
  const modal = $("modalContent");
  modal.innerHTML = `
    <h3>Nhập mã phòng</h3>
    <input id="mJoinCode" placeholder="VD: AB12CD" maxlength="6" style="text-transform:uppercase">
    <input id="mJoinPassword" placeholder="Mật khẩu (nếu có)" type="password">
    <div class="modal-actions">
      <button class="btn-outline" onclick="closeModal()">Hủy</button>
      <button class="btn-gold" id="mJoinConfirm">Tham gia</button>
    </div>
  `;
  show($("modalOverlay"));
  $("mJoinConfirm").onclick = async () => {
    const code = $("mJoinCode").value.trim().toUpperCase();
    const pass = $("mJoinPassword").value.trim();
    if (!code) return toast("Nhập mã phòng", "error");
    const codeSnap = await get(ref(db, `roomCodes/${code}`));
    if (!codeSnap.exists()) return toast("Mã phòng không tồn tại", "error");
    const roomId = codeSnap.val();
    const roomSnap = await get(ref(db, `rooms/${roomId}`));
    if (!roomSnap.exists()) return toast("Phòng không tồn tại", "error");
    const room = roomSnap.val();
    if (room.settings.isPrivate && room.settings.password && room.settings.password !== pass) {
      return toast("Sai mật khẩu", "error");
    }
    closeModal();
    await joinRoom(roomId, room);
  };
});

$("quickPlayBtn").addEventListener("click", async () => {
  const snap = await get(ref(db, "rooms"));
  if (!snap.exists()) return toast("Không có phòng nào. Hãy tạo phòng!", "error");
  const rooms = snap.val();
  for (const [id, r] of Object.entries(rooms)) {
    if (!r.settings || r.settings.isPrivate) continue;
    if (r.gameState && r.gameState.status !== "waiting") continue;
    const cnt = r.players ? Object.keys(r.players).length : 0;
    if (cnt < r.settings.maxPlayers) {
      await joinRoom(id, r);
      return;
    }
  }
  toast("Không có phòng trống. Hãy tạo phòng mới!", "error");
});

async function joinRoom(roomId, room) {
  const uid = State.user.uid;
  if (room.players && room.players[uid]) {
    await enterRoom(roomId);
    return;
  }
  const cnt = room.players ? Object.keys(room.players).length : 0;
  if (cnt >= room.settings.maxPlayers) return toast("Phòng đã đầy", "error");
  const player = {
    uid,
    nickname: State.profile.nickname,
    avatar: State.profile.avatar,
    ready: false,
    isHost: false,
    coins: State.profile.coins
  };
  await set(ref(db, `rooms/${roomId}/players/${uid}`), player);
  await update(ref(db, `users/${uid}/profile`), { currentRoom: roomId });
  await enterRoom(roomId);
}

async function enterRoom(roomId) {
  State.currentRoomId = roomId;
  $("lobbyView").classList.remove("active");
  $("roomView").classList.add("active");
  $("gameView").classList.remove("active");
  setupRoomListeners(roomId);
}

// ==================== ROOM LISTENERS ====================
function teardownRoomListeners() {
  State.roomListeners.forEach(fn => fn());
  State.roomListeners = [];
  if (State.gameUnsub) { State.gameUnsub(); State.gameUnsub = null; }
}

function setupRoomListeners(roomId) {
  teardownRoomListeners();

  // Settings
  const settingsRef = ref(db, `rooms/${roomId}/settings`);
  const unsubSettings = onValue(settingsRef, s => {
    if (!s.exists()) { leaveRoomUI(); return; }
    const st = s.val();
    State.isHost = st.hostId === uid();
    $("roomName").textContent = st.name;
    $("roomCodeText").textContent = st.code;
    if (State.isHost) show($("startGameBtn")); else hide($("startGameBtn"));
  });
  State.roomListeners.push(unsubSettings);

  // Players
  const playersRef = ref(db, `rooms/${roomId}/players`);
  const unsubPlayers = onValue(playersRef, s => {
    const container = $("roomPlayers");
    container.innerHTML = "";
    if (!s.exists()) { leaveRoomUI(); return; }
    const players = s.val();
    const u = uid();
    State.isReady = !!players[u]?.ready;
    $("readyBtn").textContent = State.isReady ? "Hủy sẵn sàng" : "Sẵn sàng";
    $("readyBtn").classList.toggle("btn-outline", State.isReady);

    Object.entries(players).forEach(([pid, p]) => {
      const div = document.createElement("div");
      div.className = "player-card";
      if (p.ready) div.classList.add("ready");
      if (p.isHost) div.classList.add("host");
      div.innerHTML = `
        <img src="${p.avatar}" alt="">
        <div class="name">${p.nickname}</div>
        <div class="status ${p.ready ? "ready-text" : ""}">${p.ready ? "✓ Sẵn sàng" : "Chưa sẵn sàng"}</div>
        ${p.isHost ? '<div class="host-badge">👑 Chủ phòng</div>' : ''}
      `;
      container.appendChild(div);
    });
  });
  State.roomListeners.push(unsubPlayers);

  // Chat
  const chatRef = query(ref(db, `rooms/${roomId}/chat`), limitToLast(50));
  const unsubChat = onValue(chatRef, s => {
    const container = $("chatMessages");
    container.innerHTML = "";
    if (!s.exists()) return;
    const msgs = [];
    s.forEach(c => msgs.push(c.val()));
    msgs.forEach(m => {
      const div = document.createElement("div");
      if (m.system) {
        div.className = "chat-msg system";
        div.textContent = m.text;
      } else {
        div.className = "chat-msg";
        div.innerHTML = `<span class="chat-name">${m.name}:</span>${m.text}`;
      }
      container.appendChild(div);
    });
    container.scrollTop = container.scrollHeight;
  });
  State.roomListeners.push(unsubChat);

  // Game state
  if (State.gameUnsub) State.gameUnsub();
  const gsRef = ref(db, `rooms/${roomId}/gameState`);
  State.gameUnsub = onValue(gsRef, s => {
    if (!s.exists()) return;
    const gs = s.val();
    if (gs.status === "playing") {
      showGameView();
      renderGame(gs);
    } else if (gs.status === "ended") {
      // xử lý kết thúc
    } else {
      showRoomView();
    }
  });
}

function leaveRoomUI() {
  teardownRoomListeners();
  State.currentRoomId = null;
  State.currentRoom = null;
  $("roomView").classList.remove("active");
  $("gameView").classList.remove("active");
  $("lobbyView").classList.add("active");
}

function showRoomView() {
  $("roomView").classList.add("active");
  $("gameView").classList.remove("active");
}
function showGameView() {
  $("roomView").classList.remove("active");
  $("gameView").classList.add("active");
}

// ==================== READY / START / LEAVE ====================
$("readyBtn").addEventListener("click", async () => {
  if (!State.currentRoomId) return;
  await update(ref(db, `rooms/${State.currentRoomId}/players/${uid()}/ready`), !State.isReady);
});

$("startGameBtn").addEventListener("click", async () => {
  if (!State.currentRoomId || !State.isHost) return;
  const snap = await get(ref(db, `rooms/${State.currentRoomId}`));
  const room = snap.val();
  const players = room.players ? Object.entries(room.players) : [];
  if (players.length < 2) return toast("Cần ít nhất 2 người chơi", "error");
  if (players.some(([,p]) => !p.ready)) return toast("Tất cả phải sẵn sàng", "error");

  // Trừ coin khi bắt đầu (client-side tạm, production nên dùng Cloud Function)
  const bet = room.settings.bet || 0;
  for (const [pid, p] of players) {
    if ((p.coins || 0) < bet) return toast(`${p.nickname} không đủ coin`, "error");
  }

  await startGame(State.currentRoomId, room);
});

async function startGame(roomId, room) {
  const uids = Object.keys(room.players);
  const deck = createDeck();
  shuffle(deck);
  const hands = {};
  const handSize = Math.floor(52 / uids.length);
  uids.forEach((pid, i) => {
    hands[pid] = deck.slice(i * handSize, (i+1) * handSize);
  });

  // Tìm người có 3 bích (3♠) đi trước (luật TLNM)
  let firstIndex = 0;
  for (let i = 0; i < uids.length; i++) {
    if (hands[uids[i]].some(c => c.rank === "3" && c.suit === "♠")) {
      firstIndex = i; break;
    }
  }

  const bet = room.settings.bet || 0;
  // Trừ coin (dùng transaction an toàn)
  for (const pid of uids) {
    await runTransaction(ref(db, `users/${pid}/profile/coins`), c => {
      if ((c || 0) < bet) return; // không đủ -> abort
      return (c || 0) - bet;
    });
  }

  await update(ref(db, `rooms/${roomId}/gameState`), {
    status: "playing",
    turnIndex: firstIndex,
    turnOrder: uids,
    played: null,
    passCount: 0,
    lastPlayOwner: null,
    hands,
    startedAt: serverTimestamp(),
    finishedOrder: []
  });
  await push(ref(db, `rooms/${roomId}/chat`), {
    system: true, text: "🎮 Trận đấu bắt đầu!", time: serverTimestamp()
  });
}

$("leaveRoomBtn").addEventListener("click", async () => {
  await leaveRoom();
});

async function leaveRoom() {
  if (!State.currentRoomId) return;
  const roomId = State.currentRoomId;
  const u = uid();
  const snap = await get(ref(db, `rooms/${roomId}/settings`));
  const settings = snap.val();
  const isHost = settings && settings.hostId === u;

  if (isHost) {
    // Chủ phòng rời -> giải tán
    await remove(ref(db, `rooms/${roomId}`));
    await remove(ref(db, `roomCodes/${settings.code}`));
    toast("Đã giải tán phòng", "success");
  } else {
    await remove(ref(db, `rooms/${roomId}/players/${u}`));
    await remove(ref(db, `rooms/${roomId}/hands/${u}`));
  }
  await update(ref(db, `users/${u}/profile`), { currentRoom: null });
  leaveRoomUI();
}

// ==================== CHAT ====================
$("chatSendBtn").addEventListener("click", sendChat);
$("chatInput").addEventListener("keydown", e => { if (e.key === "Enter") sendChat(); });
async function sendChat() {
  const txt = $("chatInput").value.trim();
  if (!txt || !State.currentRoomId) return;
  await push(ref(db, `rooms/${State.currentRoomId}/chat`), {
    name: State.profile.nickname,
    text: txt,
    time: serverTimestamp()
  });
  $("chatInput").value = "";
}

// ==================== GAME LOGIC ====================
function createDeck() {
  const suits = ["♠", "♥", "♦", "♣"];
  const ranks = ["3","4","5","6","7","8","9","10","J","Q","K","A","2"];
  const deck = [];
  for (const s of suits) for (const r of ranks) deck.push({ rank: r, suit: s });
  return deck;
}
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}
const RANK_VALUE = { "3":3,"4":4,"5":5,"6":6,"7":7,"8":8,"9":9,"10":10,"J":11,"Q":12,"K":13,"A":14,"2":15 };
const SUIT_VALUE = { "♠":1, "♣":2, "♦":3, "♥":4 };

function cardSortKey(c) {
  return RANK_VALUE[c.rank] * 10 + SUIT_VALUE[c.suit];
}
function sortHand(hand) { return hand.slice().sort((a,b) => cardSortKey(a) - cardSortKey(b)); }

// Đếm / nhận dạng tổ hợp
function getCombo(cards) {
  if (!cards || !cards.length) return null;
  const sorted = sortHand(cards);
  const n = sorted.length;
  const ranks = sorted.map(c => RANK_VALUE[c.rank]);

  // Bài lẻ
  if (n === 1) return { type: "single", value: ranks[0], cards: sorted };
  // Đôi
  if (n === 2 && ranks[0] === ranks[1]) return { type: "pair", value: ranks[0], cards: sorted };
  // Ba
  if (n === 3 && ranks[0] === ranks[1] && ranks[1] === ranks[2]) return { type: "triple", value: ranks[0], cards: sorted };
  // Tứ quý
  if (n === 4 && ranks.every(r => r === ranks[0])) return { type: "quad", value: ranks[0], cards: sorted };
  // Ba đôi thông
  if (n === 6 && isStraightPairs(sorted)) return { type: "threePairs", value: ranks[n-1], cards: sorted };
  // Bốn đôi thông
  if (n === 8 && isStraightPairs(sorted)) return { type: "fourPairs", value: ranks[n-1], cards: sorted };
  // Sảnh (≥3, không chứa 2)
  if (n >= 3 && isStraight(sorted)) return { type: "straight", value: ranks[n-1], length: n, cards: sorted };

  return null;
}
function isStraight(sorted) {
  const ranks = sorted.map(c => RANK_VALUE[c.rank]);
  if (ranks.includes(15)) return false;
  for (let i = 1; i < ranks.length; i++) if (ranks[i] !== ranks[i-1] + 1) return false;
  return true;
}
function isStraightPairs(sorted) {
  if (sorted.length % 2 !== 0) return false;
  const ranks = sorted.map(c => RANK_VALUE[c.rank]);
  const counts = {};
  ranks.forEach(r => counts[r] = (counts[r]||0) + 1);
  const vals = Object.keys(counts).map(Number).sort((a,b) => a-b);
  if (vals.some(v => counts[v] !== 2)) return false;
  if (vals.includes(15)) return false;
  for (let i = 1; i < vals.length; i++) if (vals[i] !== vals[i-1] + 1) return false;
  return vals.length === 3 || vals.length === 4;
}

// Kiểm tra combo mới có chặt được combo cũ không
function canBeat(newCombo, oldCombo) {
  if (!oldCombo) return true;
  const nt = newCombo.type, ot = oldCombo.type;

  // Chặt đặc biệt
  // Tứ quý chặt 1 heo, đôi heo, ba đôi thông
  if (nt === "quad") {
    if (ot === "single" && oldCombo.value === 15) return true;
    if (ot === "pair" && oldCombo.value === 15) return true;
    if (ot === "threePairs") return true;
    if (ot === "quad") return newCombo.value > oldCombo.value;
  }
  // Ba đôi thông chặt 1 heo, ba đôi thông nhỏ hơn
  if (nt === "threePairs") {
    if (ot === "single" && oldCombo.value === 15) return true;
    if (ot === "threePairs") return newCombo.value > oldCombo.value;
    if (ot === "quad") return false;
  }
  // Bốn đôi thông chặt 1 heo, đôi heo, ba đôi thông, tứ quý
  if (nt === "fourPairs") {
    if (ot === "single" && oldCombo.value === 15) return true;
    if (ot === "pair" && oldCombo.value === 15) return true;
    if (ot === "threePairs" || ot === "quad") return true;
    if (ot === "fourPairs") return newCombo.value > oldCombo.value;
  }

  // Cùng loại, so sánh value
  if (nt !== ot) return false;
  if (nt === "straight" && newCombo.length !== oldCombo.length) return false;
  return newCombo.value > oldCombo.value;
}

// ==================== RENDER GAME ====================
function renderGame(gs) {
  const u = uid();
  if (!gs.hands || !gs.hands[u]) return;
  State.myHand = sortHand(gs.hands[u] || []);
  State.currentPlay = gs.played || null;
  State.myTurn = gs.turnOrder && gs.turnOrder[gs.turnIndex] === u;

  // Render bàn (slots)
  renderSlots(gs);
  // Render bài trên bàn
  renderPlayed(gs);
  // Render bài mình
  renderMyHand();
  // Turn indicator
  const turnUid = gs.turnOrder ? gs.turnOrder[gs.turnIndex] : null;
  const turnPlayer = turnUid && gs.handPlayers ? null : null;
  $("turnIndicator").textContent = State.myTurn ? "🎯 Lượt của bạn!" : "Đang chờ...";
  $("turnIndicator").style.color = State.myTurn ? "#2ecc71" : "#ffd700";
}

function renderSlots(gs) {
  const u = uid();
  const order = gs.turnOrder || [];
  const turnUid = order[gs.turnIndex];
  const positions = ["slot0", "slot1", "slot2", "slot3"];
  positions.forEach(p => $(p).innerHTML = "");

  // vị trí của mình là slot0 (bottom). Người kế tiếp bên trái, v.v.
  const myIdx = order.indexOf(u);
  for (let i = 0; i < order.length; i++) {
    const pid = order[i];
    const relPos = (i - myIdx + order.length) % order.length;
    const slotId = ["slot0","slot1","slot2","slot3"][relPos];
    const slot = $(slotId);
    const hand = gs.hands[pid] || [];
    const playerSnap = gs.playerInfo && gs.playerInfo[pid];
    // Lấy thông tin từ room.players (cache vào gs.playerInfo lúc start)
    const name = (gs.playerNames && gs.playerNames[pid]) || "Player";
    const avatar = (gs.playerAvatars && gs.playerAvatars[pid]) || `https://api.dicebear.com/7.x/adventurer/svg?seed=${pid}`;
    const isTurn = pid === turnUid;
    const isPassed = gs.played && gs.played.passers && gs.played.passers[pid];

    slot.className = "player-slot " + ["bottom","top","left","right"][relPos];
    if (isTurn) slot.classList.add("active-turn");
    if (isPassed) slot.classList.add("passed");
    slot.innerHTML = `
      <img class="slot-avatar" src="${avatar}">
      <div class="slot-info">
        <div class="slot-name">${name}</div>
        <div class="slot-cards">${hand.length} lá</div>
      </div>
    `;
  }
}

function renderPlayed(gs) {
  const cont = $("playedCards");
  cont.innerHTML = "";
  if (!gs.played || !gs.played.cards) return;
  const cards = sortHand(gs.played.cards);
  cards.forEach(c => cont.appendChild(createCardEl(c, true)));
}

function renderMyHand() {
  const cont = $("myHand");
  cont.innerHTML = "";
  State.myHand.forEach(c => {
    const el = createCardEl(c, false);
    if (State.selectedCards.has(cardKey(c))) el.classList.add("selected");
    el.addEventListener("click", () => {
      const k = cardKey(c);
      if (State.selectedCards.has(k)) State.selectedCards.delete(k);
      else State.selectedCards.add(k);
      renderMyHand();
    });
    cont.appendChild(el);
  });
}

function cardKey(c) { return c.rank + c.suit; }

function createCardEl(c, small) {
  const el = document.createElement("div");
  el.className = "card " + ((c.suit === "♥" || c.suit === "♦") ? "red" : "black");
  if (small) el.classList.add("small");
  const suitSymbol = { "♠":"♠", "♥":"♥", "♦":"♦", "♣":"♣" }[c.suit];
  el.innerHTML = `
    <div class="card-rank">${c.rank}${suitSymbol}</div>
    <div class="card-suit-big">${suitSymbol}</div>
  `;
  return el;
}

// ==================== ACTIONS ====================
$("sortBtn").addEventListener("click", () => {
  State.myHand = sortHand(State.myHand);
  renderMyHand();
});
$("hintBtn").addEventListener("click", () => {
  if (!State.currentPlay) {
    if (State.myHand.length) {
      State.selectedCards.clear();
      State.selectedCards.add(cardKey(State.myHand[0]));
      renderMyHand();
    }
    return;
  }
  // Gợi ý đơn giản: tìm combo nhỏ nhất có thể chặt
  for (let n = 1; n <= State.myHand.length; n++) {
    const combos = getCombinations(State.myHand, n);
    for (const combo of combos) {
      const cb = getCombo(combo);
      if (cb && canBeat(cb, State.currentPlay.combo)) {
        State.selectedCards.clear();
        combo.forEach(c => State.selectedCards.add(cardKey(c)));
        renderMyHand();
        toast("Đã gợi ý tổ hợp!");
        return;
      }
    }
  }
  toast("Không tìm được tổ hợp chặt!", "error");
});

function getCombinations(arr, k) {
  const res = [];
  const rec = (start, cur) => {
    if (cur.length === k) { res.push(cur.slice()); return; }
    for (let i = start; i < arr.length; i++) { cur.push(arr[i]); rec(i+1, cur); cur.pop(); }
  };
  rec(0, []);
  return res;
}

$("playBtn").addEventListener("click", async () => {
  if (!State.myTurn) return toast("Chưa đến lượt bạn", "error");
  const cards = Array.from(State.selectedCards).map(k => {
    const rank = k.slice(0, -1), suit = k.slice(-1);
    return { rank, suit };
  });
  if (!cards.length) return toast("Chọn bài trước", "error");
  const combo = getCombo(cards);
  if (!combo) return toast("Tổ hợp không hợp lệ", "error");
  if (State.currentPlay && !canBeat(combo, State.currentPlay.combo)) {
    return toast("Bài không chặt được!", "error");
  }

  const roomId = State.currentRoomId;
  const u = uid();
  // Cập nhật hands
  const snap = await get(ref(db, `rooms/${roomId}/gameState`));
  const gs = snap.val();
  const hand = gs.hands[u] || [];
  const newHand = hand.filter(c => !cards.some(x => x.rank === c.rank && x.suit === c.suit));
  const gsRef = ref(db, `rooms/${roomId}/gameState`);

  await runTransaction(gsRef, (cur) => {
    if (!cur) return cur;
    if (cur.turnOrder[cur.turnIndex] !== u) return; // không phải lượt
    cur.hands[u] = newHand;
    cur.played = {
      cards,
      combo,
      owner: u,
      passers: {}
    };
    cur.passCount = 0;

    // Nếu hết bài -> thắng
    if (newHand.length === 0) {
      cur.status = "ended";
      cur.winner = u;
      return cur;
    }
    // Chuyển lượt
    cur.turnIndex = nextTurnIndex(cur);
    return cur;
  });

  State.selectedCards.clear();
  playSound("play");

  // Kiểm tra kết thúc
  const after = await get(gsRef);
  if (after.val().status === "ended") {
    await handleGameEnd(roomId, after.val());
  }
});

async function handleGameEnd(roomId, gs) {
  const roomSnap = await get(ref(db, `rooms/${roomId}`));
  const room = roomSnap.val();
  const winner = gs.winner;
  const bet = room.settings.bet || 0;
  const pot = bet * Object.keys(gs.turnOrder).length;
  // Winner nhận pot (trừ thuế 0%)
  await runTransaction(ref(db, `users/${winner}/profile/coins`), c => (c || 0) + pot);

  // Cập nhật stats
  for (const pid of gs.turnOrder) {
    const isWin = pid === winner;
    await runTransaction(ref(db, `users/${pid}/stats/totalGames`), c => (c || 0) + 1);
    if (isWin) await runTransaction(ref(db, `users/${pid}/stats/wins`), c => (c || 0) + 1);
    else await runTransaction(ref(db, `users/${pid}/stats/losses`), c => (c || 0) + 1);
    await runTransaction(ref(db, `users/${pid}/stats/rankPoints`), c => (c || 0) + (isWin ? 10 : -5));
    await push(ref(db, `gameHistory/${pid}`), {
      roomId, winner: isWin, coinsChange: isWin ? pot - bet : -bet,
      time: serverTimestamp()
    });
  }
  await update(ref(db, `rooms/${roomId}/gameState`), { status: "ended" });
  await push(ref(db, `rooms/${roomId}/chat`), {
    system: true, text: `🏆 ${room.players[winner].nickname} thắng!`, time: serverTimestamp()
  });
  showWinModal(winner, pot);
}

function nextTurnIndex(gs) {
  let idx = gs.turnIndex;
  for (let i = 0; i < gs.turnOrder.length; i++) {
    idx = (idx + 1) % gs.turnOrder.length;
    const pid = gs.turnOrder[idx];
    // bỏ qua người đã pass
    if (gs.played && gs.played.passers && gs.played.passers[pid]) continue;
    // bỏ qua người hết bài
    if ((gs.hands[pid] || []).length === 0) continue;
    return idx;
  }
  return gs.turnIndex;
}

$("passBtn").addEventListener("click", async () => {
  if (!State.myTurn) return toast("Chưa đến lượt bạn", "error");
  if (!State.currentPlay) return toast("Bạn phải đánh lá đầu tiên", "error");
  const roomId = State.currentRoomId, u = uid();
  const gsRef = ref(db, `rooms/${roomId}/gameState`);
  await runTransaction(gsRef, (cur) => {
    if (!cur) return cur;
    if (cur.turnOrder[cur.turnIndex] !== u) return;
    if (!cur.played) return;
    cur.played.passers = cur.played.passers || {};
    cur.played.passers[u] = true;
    cur.passCount = (cur.passCount || 0) + 1;
    // Nếu tất cả (trừ owner) pass -> reset vòng, owner đánh trước
    const remaining = cur.turnOrder.filter(p => p !== cur.played.owner && (cur.hands[p]||[]).length > 0);
    const allPassed = remaining.every(p => cur.played.passers[p]);
    if (allPassed) {
      const ownerIdx = cur.turnOrder.indexOf(cur.played.owner);
      cur.turnIndex = ownerIdx;
      cur.played = { ...cur.played, passers: {} }; // giữ bài nhưng xoá passers? Thực tế reset bài
      cur.played = null; // reset bàn cho vòng mới
    } else {
      cur.turnIndex = nextTurnIndex(cur);
    }
    return cur;
  });
  State.selectedCards.clear();
});

// ==================== WIN MODAL ====================
function showWinModal(winnerUid, coins) {
  const isMe = winnerUid === uid();
  $("modalContent").innerHTML = `
    <div class="win-modal">
      <div class="trophy">${isMe ? "🏆" : "🎉"}</div>
      <h2>${isMe ? "BẠN THẮNG!" : "KẾT THÚC"}</h2>
      <p>${isMe ? `+${coins.toLocaleString("vi-VN")} coin` : "Chúc may mắn lần sau!"}</p>
      <div class="modal-actions">
        <button class="btn-gold" onclick="leaveRoomAfterGame()">Về Lobby</button>
      </div>
    </div>
  `;
  show($("modalOverlay"));
}
window.leaveRoomAfterGame = async () => {
  closeModal();
  await leaveRoom();
};

// ==================== SHOP ====================
const DEFAULT_SHOP = [
  { id: "av_1", type: "avatar", name: "Avatar Rồng", price: 5000, img: "https://api.dicebear.com/7.x/adventurer/svg?seed=dragon" },
  { id: "av_2", type: "avatar", name: "Avatar Mèo", price: 5000, img: "https://api.dicebear.com/7.x/adventurer/svg?seed=cat" },
  { id: "fr_1", type: "frame", name: "Khung Vàng", price: 10000, img: "https://api.dicebear.com/7.x/adventurer/svg?seed=gold" },
  { id: "tb_1", type: "table", name: "Bàn Xanh", price: 15000, img: "https://api.dicebear.com/7.x/adventurer/svg?seed=table" }
];

async function loadShopItems() {
  const snap = await get(ref(db, "shop"));
  if (!snap.exists()) {
    State.shopItems = DEFAULT_SHOP;
    for (const it of DEFAULT_SHOP) await set(ref(db, `shop/${it.id}`), it);
  } else {
    State.shopItems = Object.values(snap.val());
  }
}

$("openShopBtn").addEventListener("click", openShop);
async function openShop() {
  await loadShopItems();
  const ownedSnap = await get(ref(db, `users/${uid()}/inventory`));
  const owned = ownedSnap.val() || {};
  $("modalContent").innerHTML = `
    <h3>🛒 Shop</h3>
    <div class="shop-grid">
      ${State.shopItems.map(it => `
        <div class="shop-item ${owned[it.id] ? "owned" : ""}">
          <img src="${it.img}" alt="">
          <div class="item-name">${it.name}</div>
          <div class="item-price">🪙 ${it.price.toLocaleString("vi-VN")}</div>
          <button class="${owned[it.id] ? "btn-outline" : "btn-gold"}" data-id="${it.id}" data-buy="${!owned[it.id]}">
            ${owned[it.id] ? "Đã sở hữu" : "Mua"}
          </button>
        </div>
      `).join("")}
    </div>
    <div class="modal-actions">
      <button class="btn-outline" onclick="closeModal()">Đóng</button>
    </div>
  `;
  show($("modalOverlay"));
  $("modalContent").querySelectorAll("[data-buy]").forEach(btn => {
    btn.onclick = async () => {
      const id = btn.dataset.id;
      const item = State.shopItems.find(x => x.id === id);
      if (!item) return;
      // Kiểm tra coin & mua
      const userRef = ref(db, `users/${uid()}/profile/coins`);
      let success = false;
      await runTransaction(userRef, c => {
        if ((c || 0) < item.price) return; // abort
        success = true;
        return (c || 0) - item.price;
      });
      if (!success) return toast("Không đủ coin!", "error");
      await set(ref(db, `users/${uid()}/inventory/${id}`), true);
      await push(ref(db, `users/${uid()}/coinHistory`), {
        type: "purchase", item: item.name, amount: -item.price, time: serverTimestamp()
      });
      toast("Mua thành công!", "success");
      openShop();
    };
  });
}

// ==================== HISTORY ====================
$("openHistoryBtn").addEventListener("click", async () => {
  const snap = await get(ref(db, `gameHistory/${uid()}`));
  $("modalContent").innerHTML = `<h3>📜 Lịch sử trận</h3><div id="histList"></div>
    <div class="modal-actions"><button class="btn-outline" onclick="closeModal()">Đóng</button></div>`;
  show($("modalOverlay"));
  const cont = $("histList");
  if (!snap.exists()) { cont.innerHTML = '<div class="empty-text">Chưa có trận nào</div>'; return; }
  const items = [];
  snap.forEach(c => items.push(c.val()));
  items.sort((a,b) => (b.time || 0) - (a.time || 0));
  items.slice(0, 30).forEach(h => {
    const div = document.createElement("div");
    div.className = "history-item";
    div.innerHTML = `
      <div>${h.winner ? '<span class="result-win">THẮNG</span>' : '<span class="result-lose">THUA</span>'}
      • ${h.coinsChange > 0 ? "+" : ""}${h.coinsChange} coin</div>
    `;
    cont.appendChild(div);
  });
});

// ==================== FRIENDS ====================
$("addFriendBtn").addEventListener("click", () => {
  $("modalContent").innerHTML = `
    <h3>➕ Thêm bạn</h3>
    <label>Nhập ID người chơi</label>
    <input id="mFriendId" placeholder="VD: P123ABC">
    <div class="modal-actions">
      <button class="btn-outline" onclick="closeModal()">Hủy</button>
      <button class="btn-gold" id="mAddFriendConfirm">Gửi lời mời</button>
    </div>
  `;
  show($("modalOverlay"));
  $("mAddFriendConfirm").onclick = async () => {
    const fid = $("mFriendId").value.trim().toUpperCase();
    if (!fid) return;
    // Tìm user có playerId này
    const usersSnap = await get(ref(db, "users"));
    let targetUid = null;
    usersSnap.forEach(u => {
      if (u.child("profile/playerId").val() === fid) targetUid = u.key;
    });
    if (!targetUid) return toast("Không tìm thấy người chơi", "error");
    if (targetUid === uid()) return toast("Không thể tự kết bạn", "error");
    await set(ref(db, `friendRequests/${targetUid}/${uid()}`), {
      from: uid(), fromName: State.profile.nickname, time: serverTimestamp()
    });
    toast("Đã gửi lời mời!", "success");
    closeModal();
  };
});

// Nghe friend request
onValue(ref(db, `friendRequests/${uid()}`), async snap => {
  if (!snap.exists()) return;
  const reqs = snap.val();
  for (const [fid, r] of Object.entries(reqs)) {
    if (confirm(`${r.fromName} muốn kết bạn với bạn?`)) {
      await set(ref(db, `users/${uid()}/friends/${fid}`), true);
      await set(ref(db, `users/${fid}/friends/${uid()}`), true);
    }
    await remove(ref(db, `friendRequests/${uid()}/${fid}`));
  }
});

async function inviteFriendToRoom(fid) {
  if (!State.currentRoomId) return toast("Bạn chưa ở trong phòng", "error");
  await set(ref(db, `roomInvites/${fid}/${State.currentRoomId}`), {
    roomId: State.currentRoomId, from: State.profile.nickname, time: serverTimestamp()
  });
  toast("Đã gửi lời mời vào phòng");
}

$("inviteFriendBtn").addEventListener("click", () => {
  toast("Chọn bạn bè trong danh sách Lobby để mời");
});

// ==================== MODAL UTILS ====================
window.closeModal = () => hide($("modalOverlay"));
$("modalOverlay").addEventListener("click", e => {
  if (e.target.id === "modalOverlay") closeModal();
});

// ==================== COPY CODE ====================
$("copyCodeBtn").addEventListener("click", () => {
  const code = $("roomCodeText").textContent;
  navigator.clipboard.writeText(code).then(() => toast("Đã copy mã phòng!", "success"));
});

// ==================== EXPOSE ====================
window.closeModal = closeModal;
window.leaveRoomAfterGame = window.leaveRoomAfterGame;
