import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  initializeAuth, inMemoryPersistence, signInWithEmailAndPassword, signOut,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, collection, doc, addDoc, setDoc, onSnapshot, query, orderBy, limit,
  startAfter, getDocs, serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig, PEOPLE, AUTO_LOCK_MINUTES } from "./config.js";

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const app = initializeApp(firebaseConfig);
// In-memory sessions: closing or reloading the page always asks for the code again.
const auth = initializeAuth(app, { persistence: inMemoryPersistence });
const db = getFirestore(app);

const PAGE = 50;
const AUTOLOCK_MS = Math.max(0, Number(AUTO_LOCK_MINUTES) || 0) * 60e3;
const ONLINE_WINDOW = 75e3;   // "online" if active within this long
const TYPING_WINDOW = 8e3;

const $ = (s) => document.querySelector(s);
const mk = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const isTouch = matchMedia("(pointer: coarse)").matches;
const ICON = {
  one: '<svg viewBox="0 0 18 12"><path d="M3 6.5 6.5 10 14 2.5"/></svg>',
  two: '<svg viewBox="0 0 18 12"><path d="M1 6.5 4.5 10 12 2.5M7.5 9.5 8 10l7.5-7.5"/></svg>',
  wait: '<svg viewBox="0 0 18 12"><circle cx="9" cy="6" r="4.5"/><path d="M9 3.8V6l1.5 1"/></svg>',
};

let S = freshState();
function freshState() {
  return {
    me: null, other: null, msgs: new Map(), oldestDoc: null, hasMore: false, loadingOlder: false,
    rendered: 0, lastT: 0, them: {}, mine: { lastRead: 0, lastDelivered: 0 },
    unsubs: [], typing: false, typingTimer: null, hiddenAt: null, hiddenTimer: null,
    heartbeat: null, statusTimer: null, statusPatch: {}, unread: 0, firstLoad: true,
  };
}

// ---------------------------------------------------------------------------
// Lock screen
// ---------------------------------------------------------------------------

const code = $("#code");

function dots() {
  const n = code.value.length;
  document.querySelectorAll("#dots i").forEach((dot, i) => dot.classList.toggle("f", i < n));
}

function addDigit(d) {
  if (code.value.length >= 6 || $("#ok").disabled) return;
  code.value += d;
  $("#lock-err").textContent = "";
  dots();
  if (code.value.length === 6) $("#lock-form").requestSubmit();
}

function lockError(msg) {
  $("#lock-err").textContent = msg;
  code.value = "";
  dots();
  const f = $("#lock-form");
  f.classList.remove("shake");
  void f.offsetWidth;
  f.classList.add("shake");
  if (navigator.vibrate) navigator.vibrate(100);
}

$("#pad").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-k]");
  if (!b) return;
  if (b.dataset.k === "del") { code.value = code.value.slice(0, -1); dots(); }
  else addDigit(b.dataset.k);
});
code.addEventListener("input", () => {
  code.value = code.value.replace(/\D/g, "").slice(0, 6);
  $("#lock-err").textContent = "";
  dots();
  if (code.value.length === 6) $("#lock-form").requestSubmit();
});

// Type the digits with a physical keyboard too.
document.addEventListener("keydown", (e) => {
  if ($("#lock").hidden || document.activeElement === code || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === "Backspace") { code.value = code.value.slice(0, -1); dots(); e.preventDefault(); }
  else if (e.key === "Enter") { $("#lock-form").requestSubmit(); e.preventDefault(); }
  else if (/^\d$/.test(e.key)) { addDigit(e.key); e.preventDefault(); }
});

$("#lock-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pin = code.value.trim();
  if ($("#ok").disabled) return;
  if (!/^\d{6}$/.test(pin)) return lockError("Enter all 6 digits.");
  $("#ok").disabled = true;
  try {
    const user = await signInWithCode(pin);
    code.value = "";
    dots();
    enterChat(user);
  } catch (err) {
    const c = err && err.code;
    lockError(
      c === "auth/too-many-requests" ? "Too many tries. Wait a few minutes and try again." :
      c === "auth/network-request-failed" ? "No internet connection." :
      ["auth/invalid-credential", "auth/wrong-password", "auth/user-not-found", "auth/invalid-login-credentials", "auth/invalid-email"].includes(c)
        ? "Wrong code." : "Could not unlock. Try again.",
    );
  } finally {
    $("#ok").disabled = false;
  }
});

// The code alone says who you are: try it against each person's account.
async function signInWithCode(pin) {
  let lastErr;
  for (const p of PEOPLE) {
    try {
      const cred = await signInWithEmailAndPassword(auth, p.email, pin);
      return cred.user;
    } catch (err) {
      lastErr = err;
      if (err.code === "auth/too-many-requests" || err.code === "auth/network-request-failed") throw err;
    }
  }
  throw lastErr;
}

function showLock() {
  $("#chat").hidden = true;
  $("#lock").hidden = false;
  document.body.classList.remove("privacy");
  document.title = "Just Us";
  code.value = "";
  dots();
  if (!isTouch) setTimeout(() => code.focus({ preventScroll: true }), 30);
}

// ---------------------------------------------------------------------------
// Entering and leaving the chat
// ---------------------------------------------------------------------------

function enterChat(user) {
  S = freshState();
  S.me = user.uid;
  const email = (user.email || "").toLowerCase();
  S.other = PEOPLE.find((p) => p.email.toLowerCase() !== email) || { name: "Them" };

  $("#o-name").textContent = S.other.name;
  $("#av").textContent = (S.other.name || "?").trim().charAt(0).toUpperCase();
  $("#lock").hidden = true;
  $("#chat").hidden = false;
  $("#lock-err").textContent = "";
  $("#list").textContent = "";
  $("#empty").hidden = true;
  renderStatus();

  // Latest messages, live.
  const q = query(collection(db, "messages"), orderBy("createdAt", "desc"), limit(PAGE));
  S.unsubs.push(onSnapshot(q, { includeMetadataChanges: true }, (snap) => {
    snap.docs.forEach(ingest);
    if (S.firstLoad && !snap.metadata.fromCache) {
      S.firstLoad = false;
      S.hasMore = snap.size >= PAGE;
      S.oldestDoc = snap.docs[snap.docs.length - 1] || null;
    }
    $("#banner").hidden = !snap.metadata.fromCache || navigator.onLine;
    afterIngest();
  }, (err) => handleDbError(err)));

  // Both people's status (presence, typing, receipts).
  S.unsubs.push(onSnapshot(collection(db, "status"), (snap) => {
    snap.docs.forEach((d) => {
      const v = d.data();
      if (d.id === S.me) {
        S.mine.lastRead = Math.max(S.mine.lastRead, v.lastRead || 0);
        S.mine.lastDelivered = Math.max(S.mine.lastDelivered, v.lastDelivered || 0);
      } else {
        S.them = v;
      }
    });
    renderTicks();
    renderStatus();
  }, (err) => handleDbError(err)));

  setStatus({ online: true, typing: false, lastActive: serverTimestamp() }, true);
  S.heartbeat = setInterval(() => {
    if (document.visibilityState === "visible") setStatus({ online: true, lastActive: serverTimestamp() }, true);
    renderStatus();
  }, 30e3);

  if (!isTouch) $("#text").focus();
}

async function lockNow() {
  if ($("#chat").hidden) return;
  const unsubs = S.unsubs;
  clearInterval(S.heartbeat);
  clearTimeout(S.hiddenTimer);
  clearTimeout(S.typingTimer);
  clearTimeout(S.statusTimer);
  // Wipe the conversation from the page.
  $("#list").textContent = "";
  $("#text").value = "";
  grow();
  showLock();
  try {
    await setDoc(doc(db, "status", S.me), { online: false, typing: false, lastSeen: serverTimestamp() }, { merge: true });
  } catch (_) { /* best effort */ }
  unsubs.forEach((u) => u());
  S = freshState();
  await signOut(auth).catch(() => {});
}
$("#lock-btn").addEventListener("click", lockNow);

function handleDbError(err) {
  if (err && err.code === "permission-denied") {
    toast("This account is not allowed in this chat. Check the UIDs in your Firestore rules.");
    lockNow();
  } else {
    toast("Connection problem. Messages will catch up automatically.");
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

function ingest(d) {
  const v = d.data({ serverTimestamps: "estimate" });
  const t = v.createdAt && v.createdAt.toMillis ? v.createdAt.toMillis() : Date.now();
  S.msgs.set(d.id, { id: d.id, from: v.from, text: v.text, t, pending: d.metadata.hasPendingWrites });
}

const sorted = () => [...S.msgs.values()].sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : 1));

function afterIngest() {
  const list = sorted();
  const fresh = list.slice(S.rendered);
  const canAppend = list.length > S.rendered
    && fresh.every((m) => m.t >= S.lastT)
    && list.slice(0, S.rendered).every((m) => m.t <= S.lastT);
  const bottom = nearEnd();

  if (canAppend) {
    let prev = list[S.rendered - 1];
    for (const m of fresh) { appendMsg(m, prev); prev = m; }
    S.rendered = list.length;
    S.lastT = prev ? prev.t : 0;
    if (bottom || fresh.some((m) => m.from === S.me)) scrollEnd();
    const incoming = fresh.filter((m) => m.from !== S.me).length;
    if (incoming && document.visibilityState !== "visible") { S.unread += incoming; updateTitle(); }
  } else if (list.length !== S.rendered) {
    renderAll();
    if (bottom) scrollEnd();
  }
  $("#empty").hidden = S.msgs.size > 0 || S.firstLoad;
  renderTicks();

  // Receipts: anything from them that reached this page is "delivered".
  let maxIn = 0;
  for (const m of S.msgs.values()) if (m.from !== S.me && !m.pending && m.t > maxIn) maxIn = m.t;
  if (maxIn > S.mine.lastDelivered) { S.mine.lastDelivered = maxIn; setStatus({ lastDelivered: maxIn }); }
  markRead();
}

function markRead() {
  if ($("#chat").hidden || document.visibilityState !== "visible" || !S.me) return;
  let maxIn = 0;
  for (const m of S.msgs.values()) if (m.from !== S.me && !m.pending && m.t > maxIn) maxIn = m.t;
  if (maxIn > S.mine.lastRead) {
    S.mine.lastRead = maxIn;
    S.mine.lastDelivered = Math.max(S.mine.lastDelivered, maxIn);
    setStatus({ lastRead: maxIn, lastDelivered: S.mine.lastDelivered });
  }
}

async function loadOlder() {
  if (S.loadingOlder || !S.hasMore || !S.oldestDoc) return;
  S.loadingOlder = true;
  $("#older").hidden = false;
  try {
    const q = query(collection(db, "messages"), orderBy("createdAt", "desc"), startAfter(S.oldestDoc), limit(PAGE));
    const snap = await getDocs(q);
    snap.docs.forEach(ingest);
    S.hasMore = snap.size >= PAGE;
    if (snap.docs.length) S.oldestDoc = snap.docs[snap.docs.length - 1];
    const sc = $("#msgs");
    const h = sc.scrollHeight;
    renderAll();
    sc.scrollTop = sc.scrollHeight - h;
  } catch (_) {
    toast("Could not load earlier messages.");
  }
  S.loadingOlder = false;
  $("#older").hidden = true;
}
$("#msgs").addEventListener("scroll", () => { if ($("#msgs").scrollTop < 100) loadOlder(); });

async function sendText() {
  const text = $("#text").value.trim();
  if (!text || !S.me) return;
  $("#text").value = "";
  grow();
  stopTyping();
  if (!isTouch) $("#text").focus();
  try {
    // Shows up instantly through the live query (as "sending") and syncs when online.
    await addDoc(collection(db, "messages"), { from: S.me, text, createdAt: serverTimestamp() });
  } catch (err) {
    $("#text").value = text;
    grow();
    toast(err && err.code === "permission-denied" ? "Not allowed to send — check your Firestore rules." : "Message not sent. Try again.");
  }
}

// ---------------------------------------------------------------------------
// Status: presence, typing, receipts
// ---------------------------------------------------------------------------

// Merge small changes into one write per ~half second.
function setStatus(patch, now) {
  Object.assign(S.statusPatch, patch);
  clearTimeout(S.statusTimer);
  S.statusTimer = setTimeout(flushStatus, now ? 0 : 500);
}
async function flushStatus() {
  const me = S.me;
  const patch = S.statusPatch;
  S.statusPatch = {};
  if (!me || !Object.keys(patch).length) return;
  try { await setDoc(doc(db, "status", me), patch, { merge: true }); } catch (_) { /* next change retries */ }
}

function stopTyping() {
  clearTimeout(S.typingTimer);
  if (S.typing) { S.typing = false; setStatus({ typing: false }, true); }
}

const ms = (ts) => (ts && ts.toMillis ? ts.toMillis() : 0);

function renderStatus() {
  const st = $("#o-status");
  const t = S.them || {};
  const now = Date.now();
  const online = t.online && now - ms(t.lastActive) < ONLINE_WINDOW;
  $("#av").classList.toggle("on", !!online);
  st.classList.remove("typing");
  if (t.typing && now - ms(t.typingAt) < TYPING_WINDOW) {
    st.textContent = "typing…";
    st.classList.add("typing");
  } else if (online) {
    st.textContent = "online";
  } else {
    const seen = Math.max(ms(t.lastSeen), ms(t.lastActive));
    st.textContent = seen ? `last seen ${dayLabel(seen, true)} at ${fmtTime(seen)}` : "";
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
function dayLabel(t, lower) {
  const d = new Date(t);
  const now = new Date();
  const y = new Date(); y.setDate(now.getDate() - 1);
  let s;
  if (d.toDateString() === now.toDateString()) s = "Today";
  else if (d.toDateString() === y.toDateString()) s = "Yesterday";
  else s = d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric", ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
  return lower && (s === "Today" || s === "Yesterday") ? s.toLowerCase() : s;
}

function msgEl(m, prev) {
  const mine = m.from === S.me;
  const row = mk("div", "row " + (mine ? "me" : "them"));
  row.dataset.id = m.id;
  if (!prev || prev.from !== m.from || m.t - prev.t > 5 * 60e3 || !sameDay(prev.t, m.t)) row.classList.add("gap");
  const b = mk("div", "b");
  b.append(mk("div", "t", m.text || ""));
  const meta = mk("div", "meta");
  meta.append(mk("span", "time", fmtTime(m.t)));
  if (mine) meta.append(mk("span", "tk"));
  b.append(meta);
  row.append(b);
  return row;
}

function appendMsg(m, prev, target) {
  const to = target || $("#list");
  if (!prev || !sameDay(prev.t, m.t)) {
    const d = mk("div", "day");
    d.append(mk("span", null, dayLabel(m.t)));
    to.append(d);
  }
  to.append(msgEl(m, prev));
}

function renderAll() {
  const list = sorted();
  const frag = document.createDocumentFragment();
  let prev = null;
  for (const m of list) { appendMsg(m, prev, frag); prev = m; }
  $("#list").textContent = "";
  $("#list").append(frag);
  S.rendered = list.length;
  S.lastT = prev ? prev.t : 0;
  renderTicks();
}

function renderTicks() {
  const read = S.them.lastRead || 0;
  const delivered = S.them.lastDelivered || 0;
  for (const el of document.querySelectorAll(".row.me")) {
    const m = S.msgs.get(el.dataset.id);
    if (!m) continue;
    const tk = el.querySelector(".tk");
    const st = m.pending ? "wait" : read >= m.t ? "read" : delivered >= m.t ? "two" : "one";
    if (tk.dataset.s === st) continue;
    tk.dataset.s = st;
    tk.innerHTML = st === "read" ? ICON.two : ICON[st];
    tk.classList.toggle("read", st === "read");
    tk.title = { read: "Read", two: "Delivered", one: "Sent", wait: "Sending" }[st];
  }
}

const nearEnd = () => { const s = $("#msgs"); return s.scrollHeight - s.scrollTop - s.clientHeight < 160; };
const scrollEnd = () => requestAnimationFrame(() => { const s = $("#msgs"); s.scrollTop = s.scrollHeight; });

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

// ---------------------------------------------------------------------------
// Composer
// ---------------------------------------------------------------------------

const text = $("#text");
function grow() {
  text.style.height = "auto";
  text.style.height = Math.min(text.scrollHeight, 150) + "px";
  $("#send").disabled = !text.value.trim();
}
text.addEventListener("input", () => {
  grow();
  if (text.value && !S.typing) { S.typing = true; setStatus({ typing: true, typingAt: serverTimestamp() }, true); }
  clearTimeout(S.typingTimer);
  S.typingTimer = setTimeout(stopTyping, 2500);
});
text.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !isTouch && !e.isComposing) { e.preventDefault(); sendText(); }
});
$("#send").addEventListener("click", sendText);

// ---------------------------------------------------------------------------
// Privacy: blur when hidden, auto-lock after being away
// ---------------------------------------------------------------------------

function updateTitle() { document.title = S.unread ? `(${S.unread}) Just Us` : "Just Us"; }

document.addEventListener("visibilitychange", () => {
  if ($("#chat").hidden) return;
  if (document.visibilityState === "hidden") {
    document.body.classList.add("privacy");
    S.hiddenAt = Date.now();
    stopTyping();
    setStatus({ online: false, lastSeen: serverTimestamp() }, true);
    if (AUTOLOCK_MS) S.hiddenTimer = setTimeout(lockNow, AUTOLOCK_MS);
  } else {
    document.body.classList.remove("privacy");
    clearTimeout(S.hiddenTimer);
    if (AUTOLOCK_MS && S.hiddenAt && Date.now() - S.hiddenAt >= AUTOLOCK_MS) { lockNow(); return; }
    S.hiddenAt = null;
    S.unread = 0;
    updateTitle();
    setStatus({ online: true, lastActive: serverTimestamp() }, true);
    markRead();
  }
});
window.addEventListener("focus", markRead);
window.addEventListener("pagehide", () => {
  if (S.me) setDoc(doc(db, "status", S.me), { online: false, typing: false, lastSeen: serverTimestamp() }, { merge: true }).catch(() => {});
});
window.addEventListener("online", () => { $("#banner").hidden = true; });
window.addEventListener("offline", () => { if (!$("#chat").hidden) $("#banner").hidden = false; });

// ---------------------------------------------------------------------------

window.__justUsReady = true;
if (String(firebaseConfig.apiKey).startsWith("PASTE")) {
  $("#lock-err").textContent = "Setup needed: fill in config.js (see README).";
}
showLock();
