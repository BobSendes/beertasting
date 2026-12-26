import { firebaseConfig, isFirebaseConfigured } from "../firebase-config.js";
import { FirestoreBackend, LocalDemoBackend } from "./backend.js";
import { compressBeerImage } from "./image.js";
import { renderQrInto } from "./qr.js";
import { buildCsvExport, computeResults } from "./scoring.js";

const SESSIONS_KEY = "hopfenrunde_sessions_v2";
const INTRO_SEEN_KEY = "hopfenrunde_intro_seen";

const store = {
  backend: null,
  tastingsList: [],
  currentTastingId: null,
  raw: null,
  state: null,
  connectionError: null,
  needsFirebaseConfig: false,

  // Navigation & UI state
  hubCreateOpen: false,
  activeTab: "main", // 'main' | 'secondary' | 'admin'
  adminSubTab: "control", // 'control' | 'rules' | 'people' | 'rounds'
  authMode: "register", // 'register' | 'login'
  editingBeerId: null,
  editingCriterionId: null,
  selectedBeerIdForVote: null,
  showNewRoundModal: false,

  // Image upload draft state (for add/edit beer form)
  pendingBeerImage: undefined, // undefined = untouched on edit, "" = removed, "data:..." = new image
  pendingAdminBeerImage: "",

  // Voting drafts
  draftVotes: {},
  dirtyBeerIds: new Set(),

  // Real-time transition tracking
  lastStatus: null,
  lastActiveBeerId: null,
  lastRevealStage: 0,
  hasLoadedRoomOnce: false,
};

// ---------------------------------------------------------------------------
// Per-Tasting Session Persistence (supports participating in multiple tastings!)
// ---------------------------------------------------------------------------

function loadSessionsMap() {
  try {
    return JSON.parse(localStorage.getItem(SESSIONS_KEY) || "{}") || {};
  } catch (_) {
    return {};
  }
}

function saveSessionForTasting(tastingId, info) {
  const map = loadSessionsMap();
  map[tastingId] = { ...info, updatedAt: new Date().toISOString() };
  localStorage.setItem(SESSIONS_KEY, JSON.stringify(map));
}

function getSessionForTasting(tastingId) {
  if (!tastingId) return null;
  return loadSessionsMap()[tastingId] || null;
}

function removeSessionForTasting(tastingId) {
  const map = loadSessionsMap();
  delete map[tastingId];
  localStorage.setItem(SESSIONS_KEY, JSON.stringify(map));
}

// ---------------------------------------------------------------------------
// Helpers & URL Routing
// ---------------------------------------------------------------------------

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getQueryParam(key) {
  return (new URLSearchParams(window.location.search).get(key) || "").trim();
}

function updateUrlParams({ t = null, join = null } = {}) {
  const url = new URL(window.location.href);
  if (t) url.searchParams.set("t", t);
  else url.searchParams.delete("t");
  if (join) url.searchParams.set("join", join);
  else url.searchParams.delete("join");
  window.history.replaceState({}, "", url.toString());
}

function getInviteUrl() {
  const ev = store.state?.event;
  if (!ev || !store.currentTastingId) return window.location.origin + window.location.pathname;
  const base = `${window.location.origin}${window.location.pathname}`;
  return `${base}?t=${encodeURIComponent(store.currentTastingId)}&join=${encodeURIComponent(ev.inviteCode)}`;
}

function toast(message, type = "info") {
  const container = document.getElementById("toast-container");
  if (!container) return;
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.25s";
    setTimeout(() => el.remove(), 260);
  }, 3200);
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatStatusBadge(status) {
  if (status === "live") return { label: "Live", cls: "pill-green" };
  if (status === "finished") return { label: "Siegerehrung 🏆", cls: "pill-amber" };
  return { label: "Anmeldung", cls: "pill-terracotta" };
}

// ---------------------------------------------------------------------------
// Intro Video Player
// ---------------------------------------------------------------------------

function showIntroVideo({ force = false } = {}) {
  if (!force) {
    if (getQueryParam("skipIntro") === "1") return;
    if (sessionStorage.getItem(INTRO_SEEN_KEY) === "1") return;
  }

  const overlay = document.getElementById("intro-overlay");
  const video = document.getElementById("intro-video");
  const soundBtn = document.getElementById("intro-sound-btn");
  const skipBtn = document.getElementById("intro-skip-btn");
  if (!overlay || !video) return;

  const closeIntro = () => {
    sessionStorage.setItem(INTRO_SEEN_KEY, "1");
    video.pause();
    overlay.classList.add("fading");
    setTimeout(() => {
      overlay.classList.add("hidden");
      overlay.classList.remove("fading");
    }, 320);
  };

  overlay.classList.remove("hidden", "fading");
  soundBtn.classList.add("hidden");
  video.currentTime = 0;

  // Bind one-time listeners cleanly
  video.onended = closeIntro;
  video.onerror = closeIntro;
  skipBtn.onclick = closeIntro;

  soundBtn.onclick = async () => {
    video.muted = false;
    video.currentTime = 0;
    soundBtn.classList.add("hidden");
    try {
      await video.play();
    } catch (_) {}
  };

  // Try playing with sound first (works when triggered by user click like Replay)
  video.muted = !force;
  const playPromise = video.play();
  if (playPromise && typeof playPromise.then === "function") {
    playPromise
      .then(() => {
        if (video.muted) {
          soundBtn.classList.remove("hidden");
        }
      })
      .catch(async () => {
        // Browser blocked unmuted autoplay -> start muted and show prominent sound button
        video.muted = true;
        soundBtn.classList.remove("hidden");
        try {
          await video.play();
        } catch (_) {
          // Even muted autoplay blocked -> user can press sound or skip
        }
      });
  }
}

// ---------------------------------------------------------------------------
// Lightbox for Beer Photos
// ---------------------------------------------------------------------------

function openLightbox(src, caption = "") {
  const box = document.getElementById("lightbox");
  const img = document.getElementById("lightbox-img");
  const cap = document.getElementById("lightbox-caption");
  if (!box || !img) return;
  img.src = src;
  cap.textContent = caption;
  box.classList.remove("hidden");
}

function initLightbox() {
  const box = document.getElementById("lightbox");
  const closeBtn = document.getElementById("lightbox-close");
  if (!box) return;
  const close = () => box.classList.add("hidden");
  closeBtn?.addEventListener("click", close);
  box.addEventListener("click", (e) => {
    if (e.target === box) close();
  });
}

// ---------------------------------------------------------------------------
// Confetti (retro colors matching the intro!)
// ---------------------------------------------------------------------------

let confettiAnim = null;
function launchConfetti() {
  const canvas = document.getElementById("confetti-canvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;

  const colors = ["#F4C443", "#D9772E", "#BD4B2E", "#2E7D4F", "#FAD45B", "#2A1A12"];
  const pieces = Array.from({ length: 130 }, () => ({
    x: Math.random() * canvas.width,
    y: -20 - Math.random() * canvas.height * 0.45,
    w: 7 + Math.random() * 7,
    h: 9 + Math.random() * 9,
    vx: (Math.random() - 0.5) * 4.5,
    vy: 2.5 + Math.random() * 4.2,
    rot: Math.random() * Math.PI * 2,
    vrot: (Math.random() - 0.5) * 0.22,
    color: colors[Math.floor(Math.random() * colors.length)],
  }));

  const start = performance.now();
  if (confettiAnim) cancelAnimationFrame(confettiAnim);

  function frame(now) {
    const elapsed = now - start;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const p of pieces) {
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.045;
      p.rot += p.vrot;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.globalAlpha = elapsed > 3000 ? Math.max(0, 1 - (elapsed - 3000) / 1400) : 1;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    }
    if (elapsed < 4500) {
      confettiAnim = requestAnimationFrame(frame);
    } else {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  }
  confettiAnim = requestAnimationFrame(frame);
}

// ---------------------------------------------------------------------------
// Derived State from Active Tasting Snapshot
// ---------------------------------------------------------------------------

function deriveState(raw) {
  if (!raw || !raw.tastingId || !raw.event) return null;

  const event = raw.event;
  const users = [...raw.users].sort((a, b) => {
    if (Boolean(a.isAdmin) !== Boolean(b.isAdmin)) return a.isAdmin ? -1 : 1;
    return String(a.createdAt || "").localeCompare(String(b.createdAt || ""));
  });
  const usersById = new Map(users.map((u) => [u.id, u]));

  const savedSession = getSessionForTasting(raw.tastingId);
  const meRaw = savedSession?.userId ? usersById.get(savedSession.userId) : null;
  const me = meRaw ? { id: meRaw.id, name: meRaw.name, isAdmin: Boolean(meRaw.isAdmin) } : null;

  const criteria = [...raw.criteria].sort(
    (a, b) => (a.sortOrder - b.sortOrder) || String(a.id).localeCompare(String(b.id))
  );

  const beersSorted = [...raw.beers].sort((a, b) => {
    const aDrawn = a.drawOrder != null ? 0 : 1;
    const bDrawn = b.drawOrder != null ? 0 : 1;
    if (aDrawn !== bDrawn) return aDrawn - bDrawn;
    if (a.drawOrder != null && b.drawOrder != null) return a.drawOrder - b.drawOrder;
    return String(a.createdAt || "").localeCompare(String(b.createdAt || ""));
  });

  const votersByBeer = new Map();
  for (const v of raw.votes) {
    if (!votersByBeer.has(v.beerId)) votersByBeer.set(v.beerId, new Set());
    votersByBeer.get(v.beerId).add(v.userId);
  }

  const totalUsers = users.length;
  const beersByOwner = new Map();
  const beersOut = beersSorted.map((b) => {
    const ownerName = usersById.get(b.ownerId)?.name || "Unbekannt";
    const rawVoters = votersByBeer.get(b.id) || new Set();
    const validVoters = new Set(
      [...rawVoters].filter((uid) => event.allowSelfRating || uid !== b.ownerId)
    );
    const eligibleVoterCount = event.allowSelfRating ? totalUsers : Math.max(totalUsers - 1, 0);
    const enriched = {
      ...b,
      ownerName,
      voterCount: validVoters.size,
      eligibleVoterCount,
      userVoted: Boolean(me && validVoters.has(me.id)),
      voterIds: [...validVoters],
    };
    if (!beersByOwner.has(b.ownerId)) beersByOwner.set(b.ownerId, []);
    beersByOwner.get(b.ownerId).push(enriched);
    return enriched;
  });

  const activeBeer = event.activeBeerId
    ? beersOut.find((b) => b.id === event.activeBeerId) || null
    : null;

  const participants = users.map((u) => {
    const ownBeers = beersByOwner.get(u.id) || [];
    const undrawnCount = ownBeers.filter((b) => b.drawOrder == null).length;
    const canVoteActive = activeBeer
      ? Boolean(event.allowSelfRating || activeBeer.ownerId !== u.id)
      : false;
    const votedActive = activeBeer ? activeBeer.voterIds.includes(u.id) : false;
    return {
      id: u.id,
      name: u.name,
      isAdmin: Boolean(u.isAdmin),
      beerCount: ownBeers.length,
      undrawnCount,
      canVoteActiveBeer: canVoteActive,
      votedActiveBeer: votedActive,
    };
  });

  const myVotes = {};
  if (me) {
    for (const v of raw.votes) {
      if (v.userId === me.id) {
        myVotes[v.beerId] = {
          ratings: { ...(v.ratings || {}) },
          comment: v.comment || "",
        };
      }
    }
  }

  const drawnBeers = beersOut.filter((b) => b.drawOrder != null);
  const undrawnBeers = beersOut.filter((b) => b.drawOrder == null);
  const currentRound = event.currentRound || 0;
  let remainingInCurrentRound = 0;
  if (currentRound > 0) {
    const drawnInRound = new Set(
      drawnBeers.filter((b) => b.roundNumber === currentRound).map((b) => b.ownerId)
    );
    const undrawnOwners = new Set(undrawnBeers.map((b) => b.ownerId));
    remainingInCurrentRound = [...undrawnOwners].filter((o) => !drawnInRound.has(o)).length;
  } else {
    remainingInCurrentRound = new Set(undrawnBeers.map((b) => b.ownerId)).size;
  }

  const nonzeroCounts = [...beersByOwner.values()].map((l) => l.length).filter((n) => n > 0);
  const unequalBeerCounts = new Set(nonzeroCounts).size > 1;

  const drawSummary = {
    totalBeers: beersOut.length,
    drawnCount: drawnBeers.length,
    remainingCount: undrawnBeers.length,
    currentRound,
    remainingInCurrentRound,
    unequalBeerCounts,
  };

  let results = null;
  let fullResults = null;
  if (event.status === "finished") {
    fullResults = computeResults({
      beers: beersSorted,
      criteria,
      votes: raw.votes,
      usersById,
      allowSelfRating: Boolean(event.allowSelfRating),
    });
    const stage = Number(event.revealStage || 0);
    const podium = fullResults.podium;
    results = {
      revealStage: stage,
      visiblePodium: {
        third: stage >= 1 && podium.length >= 3 ? podium[2] : null,
        second: stage >= 2 && podium.length >= 2 ? podium[1] : null,
        first: stage >= 3 && podium.length >= 1 ? podium[0] : null,
        podiumCount: podium.length,
      },
      leaderboard: stage >= 4 ? fullResults.leaderboard : [],
      categoryWinners: stage >= 4 ? fullResults.categoryWinners : [],
      scouts: stage >= 4 ? fullResults.scouts : [],
      totalRatedBeers: fullResults.totalRatedBeers,
    };
  }

  return {
    tastingId: raw.tastingId,
    event,
    me,
    participants,
    criteria,
    beers: beersOut,
    myVotes,
    activeBeer,
    drawSummary,
    results,
    fullResults,
  };
}

function syncDraftVotes(state) {
  if (!state || !state.myVotes) return;
  for (const [beerId, voteData] of Object.entries(state.myVotes)) {
    if (!store.dirtyBeerIds.has(beerId)) {
      store.draftVotes[beerId] = {
        ratings: { ...(voteData.ratings || {}) },
        comment: voteData.comment || "",
      };
    }
  }
}

function getDraftForBeer(beerId) {
  if (!store.draftVotes[beerId]) {
    const serverVote = store.state?.myVotes?.[beerId];
    store.draftVotes[beerId] = {
      ratings: { ...(serverVote?.ratings || {}) },
      comment: serverVote?.comment || "",
    };
  }
  return store.draftVotes[beerId];
}

function handleRoomSnapshot(raw) {
  store.raw = raw;
  const next = deriveState(raw);
  store.state = next;

  if (!next) {
    render();
    return;
  }

  syncDraftVotes(next);

  const newStatus = next.event?.status || null;
  if (store.lastStatus && newStatus && store.lastStatus !== newStatus) {
    store.activeTab = "main";
    store.selectedBeerIdForVote = null;
  }
  store.lastStatus = newStatus;

  const newActiveId = next.event?.activeBeerId || null;
  if (newActiveId && newActiveId !== store.lastActiveBeerId) {
    if (store.hasLoadedRoomOnce && newStatus === "live" && next.activeBeer) {
      toast(
        `🎲 Runde ${next.activeBeer.roundNumber}: ${next.activeBeer.name} (von ${next.activeBeer.ownerName})!`,
        "success"
      );
      store.selectedBeerIdForVote = null;
    }
    store.lastActiveBeerId = newActiveId;
  } else if (!newActiveId) {
    store.lastActiveBeerId = null;
  }

  const stage = Number(next.event?.revealStage || 0);
  if (newStatus === "finished" && stage >= 3 && store.lastRevealStage < 3) {
    launchConfetti();
  }
  store.lastRevealStage = stage;
  store.hasLoadedRoomOnce = true;

  render();
}

async function enterTasting(tastingId, { joinCode = null } = {}) {
  store.currentTastingId = tastingId;
  store.activeTab = "main";
  store.adminSubTab = "control";
  store.editingBeerId = null;
  store.editingCriterionId = null;
  store.pendingBeerImage = undefined;
  store.selectedBeerIdForVote = null;
  store.draftVotes = {};
  store.dirtyBeerIds.clear();
  store.lastStatus = null;
  store.lastActiveBeerId = null;
  store.lastRevealStage = 0;
  store.hasLoadedRoomOnce = false;

  updateUrlParams({ t: tastingId, join: joinCode });
  await store.backend.openTasting(tastingId);
  window.scrollTo({ top: 0, behavior: "instant" });
}

function leaveToHub() {
  store.backend.closeTasting();
  store.currentTastingId = null;
  store.state = null;
  store.raw = null;
  store.hubCreateOpen = false;
  updateUrlParams({ t: null, join: null });
  render();
}

// ---------------------------------------------------------------------------
// Render: Firebase Not Configured / Connection Error
// ---------------------------------------------------------------------------

function renderFirebaseSetupGuide() {
  return `
    <main class="main-content" style="justify-content:center; padding-top: 24px;">
      <div style="text-align:center;">
        <div class="retro-badge-ring"><img src="./assets/logo.webp" alt="HopfenRunde Logo" class="logo-img" /></div>
        <h1 class="retro-wordmark">HopfenRunde</h1>
        <p class="muted small" style="margin:0;">Verbinde dein kostenloses Firebase-Projekt.</p>
      </div>
      <div class="card card-highlight form-stack">
        <div class="section-label">In 3 Minuten online</div>
        <ol class="step-list">
          <li>Öffne <strong>console.firebase.google.com</strong> und erstelle ein kostenloses Projekt.</li>
          <li>Erstelle eine <strong>Firestore Database</strong> im <strong>Testmodus</strong>.</li>
          <li>Trage die <code>firebaseConfig</code>-Werte in <code>docs/firebase-config.js</code> ein.</li>
        </ol>
        <button type="button" id="start-demo-btn" class="btn btn-primary btn-full">
          🧪 Lokal im Demo-Modus ausprobieren
        </button>
      </div>
    </main>
  `;
}

function renderConnectionError() {
  return `
    <main class="main-content" style="justify-content:center; padding-top: 24px;">
      <div class="card card-highlight form-stack">
        <div class="section-label">Verbindungsproblem mit Firebase</div>
        <h2 class="card-title">Firestore konnte nicht erreicht werden</h2>
        <div class="notice notice-red">${esc(store.connectionError)}</div>
        <button type="button" class="btn btn-primary btn-full" onclick="location.reload()">🔄 Erneut versuchen</button>
      </div>
    </main>
  `;
}

// ---------------------------------------------------------------------------
// Render: Multi-Tasting Hub ("Runden-Auswahl & Neue Runde erstellen")
// ---------------------------------------------------------------------------

function renderNewTastingForm({ id = "create-tasting-form", showCloneOption = false, defaultAdminName = "" } = {}) {
  return `
    <form id="${id}" class="form-stack">
      <div class="field">
        <label for="new-title">Name der Tasting-Runde *</label>
        <input id="new-title" type="text" required placeholder="z. B. Sommer-Biertasting 2026" />
      </div>
      <div class="field">
        <label for="new-desc">Kurze Info / Treffpunkt (optional)</label>
        <textarea id="new-desc" placeholder="z. B. Jeder bringt 3 Biere mit – Samstag ab 19 Uhr!"></textarea>
      </div>
      <div class="form-row">
        <div class="field">
          <label for="new-admin-name">Dein Admin-Name *</label>
          <input id="new-admin-name" type="text" required value="${esc(defaultAdminName)}" placeholder="z. B. Ben" />
        </div>
        <div class="field">
          <label for="new-admin-pin">Deine Admin-PIN (min. 4 Zeichen) *</label>
          <input id="new-admin-pin" type="password" inputmode="numeric" required minlength="4" placeholder="z. B. 1234" />
        </div>
      </div>

      <label class="checkbox-row">
        <input id="new-hide-others" type="checkbox" checked />
        <span class="small"><strong>🙈 Geheim-Modus:</strong> Teilnehmer sehen vor der Auslosung nicht die Biere der anderen</span>
      </label>

      <label class="checkbox-row">
        <input id="new-self-rate" type="checkbox" />
        <span class="small">Teilnehmer dürfen auch ihr <strong>eigenes</strong> Bier bewerten</span>
      </label>

      ${showCloneOption ? `
        <label class="checkbox-row">
          <input id="new-clone-criteria" type="checkbox" checked />
          <span class="small">Bewertungsfaktoren aus der aktuellen Runde übernehmen</span>
        </label>
      ` : ""}

      <button type="submit" class="btn btn-primary btn-full">🍻 Neue Runde erstellen</button>
    </form>
  `;
}

function renderHubScreen() {
  const sessions = loadSessionsMap();
  const allTastings = store.tastingsList || [];
  const myTastings = allTastings.filter((t) => Boolean(sessions[t.id]));
  const otherTastings = allTastings.filter((t) => !sessions[t.id]);

  return `
    ${store.backend?.mode === "demo" ? `<div class="demo-banner">🧪 Lokaler Demo-Modus (nur dieser Browser)</div>` : ""}
    <main class="main-content" style="padding-top: 20px;">
      <div style="text-align:center;">
        <div class="retro-badge-ring"><img src="./assets/logo.webp" alt="HopfenRunde Logo" class="logo-img" /></div>
        <h1 class="retro-wordmark">HopfenRunde</h1>
        <p class="muted small" style="margin:0 0 8px;">Tritt einer Biertasting-Runde bei oder starte eine neue!</p>
        <button type="button" id="replay-intro-btn" class="icon-chip">🎬 Intro abspielen</button>
      </div>

      <!-- 1. Join by Invite Code -->
      <form id="hub-join-form" class="card card-highlight form-stack">
        <div class="section-label">Per Einladungs-Code beitreten</div>
        <div style="display:flex; gap:8px;">
          <input id="hub-join-code" type="text" required placeholder="Code z. B. 7K4P9Q" style="text-transform:uppercase; letter-spacing:0.14em; font-weight:800;" />
          <button type="submit" class="btn btn-primary" style="flex-shrink:0;">Beitreten →</button>
        </div>
      </form>

      <!-- 2. My Saved / Joined Tastings -->
      ${myTastings.length > 0 ? `
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Deine Runden (${myTastings.length})</h2>
          </div>
          <div class="list">
            ${myTastings.map((t) => {
              const sess = sessions[t.id];
              const badge = formatStatusBadge(t.status);
              return `
                <div class="list-item">
                  <div class="item-main">
                    <div class="pills" style="margin-bottom:4px;">
                      <span class="pill ${badge.cls}">${badge.label}</span>
                      ${sess?.isAdmin ? `<span class="admin-badge">Admin</span>` : ""}
                      ${t.hideOtherBeersBeforeDraw ? `<span class="pill">🙈 Geheim</span>` : ""}
                    </div>
                    <div class="item-title">${esc(t.title)}</div>
                    <div class="tiny muted">Angemeldet als <strong>${esc(sess?.name || "Gast")}</strong> · Code: ${esc(t.inviteCode)}</div>
                  </div>
                  <div class="item-actions">
                    <button type="button" class="btn btn-primary btn-sm" data-open-tasting="${esc(t.id)}">Öffnen →</button>
                  </div>
                </div>
              `;
            }).join("")}
          </div>
        </div>
      ` : ""}

      <!-- 3. Create New Independent Tasting -->
      <div class="card">
        <div class="card-header" style="margin-bottom: ${store.hubCreateOpen ? "12px" : "0"};">
          <div>
            <h2 class="card-title">Neue Tasting-Runde anlegen</h2>
            <div class="tiny muted">Unabhängige Runde mit eigenem Link, Faktoren & Siegerehrung</div>
          </div>
          <button type="button" id="toggle-hub-create" class="btn ${store.hubCreateOpen ? "btn-secondary" : "btn-terracotta"} btn-sm">
            ${store.hubCreateOpen ? "Zuklappen" : "➕ Neu"}
          </button>
        </div>
        ${store.hubCreateOpen ? renderNewTastingForm({ id: "create-tasting-form" }) : ""}
      </div>

      <!-- 4. Other existing tastings (click to log in / join with code) -->
      ${otherTastings.length > 0 ? `
        <div class="card">
          <div class="card-header">
            <h3 class="card-title">Weitere aktive Runden (${otherTastings.length})</h3>
          </div>
          <div class="list">
            ${otherTastings.map((t) => {
              const badge = formatStatusBadge(t.status);
              return `
                <div class="list-item">
                  <div class="item-main">
                    <div class="pills" style="margin-bottom:4px;">
                      <span class="pill ${badge.cls}">${badge.label}</span>
                    </div>
                    <div class="item-title">${esc(t.title)}</div>
                    <div class="tiny muted">Admin: ${esc(t.adminName || "Host")}</div>
                  </div>
                  <div class="item-actions">
                    <button type="button" class="btn btn-secondary btn-sm" data-open-tasting="${esc(t.id)}">Auswählen</button>
                  </div>
                </div>
              `;
            }).join("")}
          </div>
        </div>
      ` : ""}
    </main>
  `;
}

// ---------------------------------------------------------------------------
// Render: Auth Screen inside a specific Tasting
// ---------------------------------------------------------------------------

function renderAuthScreen() {
  const ev = store.state.event;
  const prefillCode = getQueryParam("join").toUpperCase();
  const isReg = store.authMode === "register";

  return `
    ${store.backend?.mode === "demo" ? `<div class="demo-banner">🧪 Lokaler Demo-Modus</div>` : ""}
    <main class="main-content" style="justify-content:center; padding-top: 18px;">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <button type="button" id="back-to-hub-btn" class="icon-chip">← Alle Runden</button>
        <button type="button" id="replay-intro-btn" class="icon-chip">🎬 Intro</button>
      </div>

      <div style="text-align:center;">
        <div class="retro-badge-ring"><img src="./assets/logo.webp" alt="HopfenRunde Logo" class="logo-img" /></div>
        <h1 class="retro-wordmark" style="font-size:1.55rem;">${esc(ev.title)}</h1>
        ${ev.description ? `<p class="muted small" style="margin: 4px 0 0;">${esc(ev.description)}</p>` : ""}
      </div>

      <div class="card card-highlight">
        <div class="segmented">
          <button type="button" class="${isReg ? "active" : ""}" data-auth-mode="register">Neu anmelden</button>
          <button type="button" class="${!isReg ? "active" : ""}" data-auth-mode="login">Einloggen</button>
        </div>

        ${isReg ? `
          <form id="register-form" class="form-stack">
            <div class="field">
              <label for="reg-code">Einladungs-Code *</label>
              <input id="reg-code" type="text" required value="${esc(prefillCode)}" placeholder="z. B. 7K4P9Q" style="text-transform:uppercase; letter-spacing:0.12em; font-weight:800;" />
            </div>
            <div class="field">
              <label for="reg-name">Dein Name *</label>
              <input id="reg-name" type="text" required placeholder="z. B. Lisa" autocomplete="name" />
            </div>
            <div class="field">
              <label for="reg-pin">Persönliche PIN (min. 4 Zeichen) *</label>
              <input id="reg-pin" type="password" inputmode="numeric" required minlength="4" placeholder="Merke dir diese PIN für den Abend" />
            </div>
            <button type="submit" class="btn btn-primary btn-full">Beitreten & Biere anmelden</button>
          </form>
        ` : `
          <form id="login-form" class="form-stack">
            <div class="field">
              <label for="login-name">Dein Name *</label>
              <input id="login-name" type="text" required placeholder="Name wie bei der Anmeldung" autocomplete="username" />
            </div>
            <div class="field">
              <label for="login-pin">Deine PIN *</label>
              <input id="login-pin" type="password" inputmode="numeric" required placeholder="Deine gewählte PIN" autocomplete="current-password" />
            </div>
            <button type="submit" class="btn btn-primary btn-full">Einloggen</button>
          </form>
        `}
      </div>

      <div class="card" style="padding: 13px 16px;">
        <div class="pills" style="justify-content:center;">
          <span class="pill">👥 ${store.state.participants.length} Teilnehmer</span>
          <span class="pill">🍺 ${store.state.beers.length} Biere angemeldet</span>
          ${ev.hideOtherBeersBeforeDraw ? `<span class="pill pill-terracotta">🙈 Geheim-Modus</span>` : ""}
        </div>
      </div>
    </main>
  `;
}

// ---------------------------------------------------------------------------
// Render: Header & Bottom Navigation
// ---------------------------------------------------------------------------

function renderHeader() {
  const { event, me, drawSummary } = store.state;
  let statusText = "Anmeldung offen";
  let dotClass = "";
  if (event.status === "live") {
    statusText = drawSummary.currentRound > 0
      ? `Live · Runde ${drawSummary.currentRound}`
      : "Live · Bereit zum Auslosen";
    dotClass = "live";
  } else if (event.status === "finished") {
    statusText = "Siegerehrung 🏆";
    dotClass = "finished";
  }

  return `
    ${store.backend?.mode === "demo" ? `<div class="demo-banner">🧪 Lokaler Demo-Modus (nur dieser Browser)</div>` : ""}
    <header class="topbar">
      <div class="brand">
        <div class="brand-ring-mini"><img src="./assets/logo.webp" alt="HopfenRunde Logo" class="logo-img" /></div>
        <div class="brand-text">
          <div class="brand-title">${esc(event.title)}</div>
          <div class="brand-sub"><span class="status-dot ${dotClass}"></span>${esc(statusText)}</div>
        </div>
      </div>
      <div class="topbar-actions">
        <button type="button" id="back-to-hub-btn" class="icon-chip" title="Runde wechseln">🗂️</button>
        <button type="button" id="replay-intro-btn" class="icon-chip" title="Intro abspielen">🎬</button>
        <div class="user-pill">
          <span>${esc(me.name)}</span>
          ${me.isAdmin ? `<span class="admin-badge">Admin</span>` : ""}
          <button type="button" id="logout-btn" class="btn-ghost" title="Ausloggen" style="padding:0 4px; min-height:22px;">↪</button>
        </div>
      </div>
    </header>
  `;
}

function renderBottomNav() {
  const { event, me } = store.state;
  const tabs = [];

  if (event.status === "registration") {
    tabs.push({ id: "main", icon: "🍺", label: "Meine Biere" });
    tabs.push({ id: "secondary", icon: "👥", label: event.hideOtherBeersBeforeDraw ? "Teilnehmer" : "Alle Biere" });
  } else if (event.status === "live") {
    tabs.push({ id: "main", icon: "⭐", label: "Bewerten" });
    tabs.push({ id: "secondary", icon: "📜", label: "Verlauf" });
  } else {
    tabs.push({ id: "main", icon: "🏆", label: "Siegerehrung" });
    tabs.push({ id: "secondary", icon: "📜", label: "Alle Biere" });
  }

  if (me.isAdmin) {
    tabs.push({ id: "admin", icon: "⚙️", label: "Admin" });
  }

  return `
    <nav class="bottom-nav">
      ${tabs.map((t) => `
        <button type="button" class="nav-btn ${store.activeTab === t.id ? "active" : ""}" data-tab="${t.id}">
          <span class="nav-icon">${t.icon}</span>
          <span>${t.label}</span>
        </button>
      `).join("")}
    </nav>
  `;
}

// ---------------------------------------------------------------------------
// Render: Beer Form with Photo Upload (used by Guests & Admin)
// ---------------------------------------------------------------------------

function renderBeerForm({ beer = null, showOwnerSelect = false, formId = "add-beer-form", isAdminForm = false } = {}) {
  const isEdit = Boolean(beer);
  const participants = store.state.participants;

  const previewImg = isAdminForm
    ? store.pendingAdminBeerImage
    : (store.pendingBeerImage !== undefined ? store.pendingBeerImage : (beer?.imageData || ""));

  return `
    <form id="${formId}" data-beer-id="${beer ? esc(beer.id) : ""}" data-is-admin-form="${isAdminForm ? "1" : "0"}" class="form-stack">
      ${showOwnerSelect ? `
        <div class="field">
          <label for="${formId}-owner">Mitgebracht von</label>
          <select id="${formId}-owner">
            ${participants.map((p) => `
              <option value="${esc(p.id)}" ${(beer ? beer.ownerId : store.state.me.id) === p.id ? "selected" : ""}>${esc(p.name)}</option>
            `).join("")}
          </select>
        </div>
      ` : ""}

      <div class="field">
        <label>Bier-Foto (optional)</label>
        <div class="photo-upload-box">
          ${previewImg
            ? `<img src="${previewImg}" alt="Vorschau" class="photo-preview" data-lightbox-src="${previewImg}" data-lightbox-cap="Vorschau" />`
            : `<div class="photo-placeholder">📷</div>`}
          <div style="flex:1; display:flex; flex-direction:column; gap:6px;">
            <label class="btn btn-secondary btn-sm" style="width:fit-content; margin:0;">
              ${previewImg ? "🔄 Foto ändern" : "📷 Foto wählen / knipsen"}
              <input type="file" accept="image/*" class="beer-photo-input" data-admin-photo="${isAdminForm ? "1" : "0"}" style="display:none;" />
            </label>
            <div class="tiny muted">Wird automatisch fürs Handy optimiert.</div>
            ${previewImg ? `<button type="button" class="btn btn-ghost btn-sm remove-photo-btn" data-admin-photo="${isAdminForm ? "1" : "0"}" style="width:fit-content; padding:2px 6px; color:var(--red);">✕ Foto entfernen</button>` : ""}
          </div>
        </div>
      </div>

      <div class="field">
        <label for="${formId}-name">Biername *</label>
        <input id="${formId}-name" type="text" required value="${esc(beer?.name || "")}" placeholder="z. B. Augustiner Edelstoff" />
      </div>
      <div class="form-row">
        <div class="field">
          <label for="${formId}-brewery">Brauerei</label>
          <input id="${formId}-brewery" type="text" value="${esc(beer?.brewery || "")}" placeholder="z. B. Augustiner-Bräu" />
        </div>
        <div class="field">
          <label for="${formId}-style">Bierstil</label>
          <input id="${formId}-style" type="text" value="${esc(beer?.style || "")}" placeholder="z. B. Helles, IPA, Pils" />
        </div>
      </div>
      <div class="form-row">
        <div class="field">
          <label for="${formId}-abv">Alkoholgehalt (%)</label>
          <input id="${formId}-abv" type="text" value="${esc(beer?.abv || "")}" placeholder="z. B. 5,6 %" />
        </div>
        <div class="field">
          <label for="${formId}-notes">Kurzinfo / Fun Fact</label>
          <input id="${formId}-notes" type="text" value="${esc(beer?.notes || "")}" placeholder="z. B. Aus dem Urlaub mitgebracht" />
        </div>
      </div>
      <div class="btn-row">
        <button type="submit" class="btn btn-primary" style="flex:1;">
          ${isEdit ? "💾 Änderungen speichern" : "➕ Bier anmelden"}
        </button>
        ${isEdit ? `<button type="button" class="btn btn-secondary" id="cancel-edit-beer">Abbrechen</button>` : ""}
      </div>
    </form>
  `;
}

// ---------------------------------------------------------------------------
// Render: Registration Phase
// ---------------------------------------------------------------------------

function renderRegistrationMain() {
  const { me, beers, event, drawSummary } = store.state;
  const myBeers = beers.filter((b) => b.ownerId === me.id);
  const editingBeer = store.editingBeerId
    ? beers.find((b) => b.id === store.editingBeerId)
    : null;

  return `
    <div class="card card-highlight">
      <div class="section-label">Willkommen, ${esc(me.name)}!</div>
      <h2 class="card-title" style="margin-bottom:6px;">Melde deine Biere an</h2>
      <p class="small muted" style="margin:0;">
        Trage alle Biere (gerne mit Foto!) ein, die du mitbringst. Sobald alle bereit sind, lost der Admin rundenweise zufällig aus.
      </p>
      ${event.description ? `<div class="notice" style="margin-top:10px;">📅 ${esc(event.description)}</div>` : ""}
      ${event.hideOtherBeersBeforeDraw ? `
        <div class="notice notice-amber" style="margin-top:10px;">
          🙈 <strong>Geheim-Modus aktiv:</strong> Deine Biere bleiben für die anderen Teilnehmer verborgen, bis sie ausgelost werden!
        </div>
      ` : ""}
      <div class="pills" style="margin-top:12px;">
        <span class="pill pill-amber">🍺 Deine Biere: ${myBeers.length}</span>
        <span class="pill">Gesamt: ${drawSummary.totalBeers} Biere</span>
        <span class="pill">👥 ${store.state.participants.length} Teilnehmer</span>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <h3 class="card-title">${editingBeer ? "Bier bearbeiten" : "Neues Bier eintragen"}</h3>
      </div>
      ${renderBeerForm({
        beer: editingBeer,
        showOwnerSelect: false,
        formId: editingBeer ? "edit-beer-form" : "add-beer-form",
        isAdminForm: false,
      })}
    </div>

    <div class="card">
      <div class="card-header">
        <h3 class="card-title">Deine angemeldeten Biere (${myBeers.length})</h3>
      </div>
      ${myBeers.length === 0 ? `
        <div class="empty-state">
          <div class="emoji">🍻</div>
          <div>Du hast noch kein Bier eingetragen.</div>
        </div>
      ` : `
        <div class="list">
          ${myBeers.map((b) => `
            <div class="list-item">
              ${b.imageData ? `<img src="${b.imageData}" alt="${esc(b.name)}" class="beer-thumb" data-lightbox-src="${b.imageData}" data-lightbox-cap="${esc(b.name)}" />` : ""}
              <div class="item-main">
                <div class="item-title">${esc(b.name)}</div>
                <div class="item-meta">
                  ${[b.brewery, b.style, b.abv].filter(Boolean).map(esc).join(" · ") || "Keine weiteren Details"}
                </div>
                ${b.notes ? `<div class="tiny muted" style="margin-top:4px;">„${esc(b.notes)}“</div>` : ""}
              </div>
              <div class="item-actions">
                <button type="button" class="btn btn-secondary btn-sm" data-edit-beer="${esc(b.id)}">✏️</button>
                <button type="button" class="btn btn-danger btn-sm" data-delete-beer="${esc(b.id)}">🗑️</button>
              </div>
            </div>
          `).join("")}
        </div>
      `}
    </div>
  `;
}

function renderAllBeersAndParticipants() {
  const { participants, beers, me, event } = store.state;

  // Respect Geheim-Modus for non-admins (and even show clearly what guests see!)
  const hideOthers = Boolean(event.hideOtherBeersBeforeDraw) && event.status !== "finished";
  const visibleBeers = hideOthers
    ? beers.filter((b) => b.ownerId === me.id || b.drawOrder != null)
    : beers;
  const hiddenCount = beers.length - visibleBeers.length;

  return `
    <div class="card">
      <div class="card-header">
        <h3 class="card-title">Teilnehmer (${participants.length})</h3>
      </div>
      <div class="pills">
        ${participants.map((p) => `
          <span class="pill ${p.id === me.id ? "pill-amber" : ""}">
            ${p.isAdmin ? "👑 " : ""}${esc(p.name)} · ${p.beerCount} 🍺
          </span>
        `).join("")}
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <h3 class="card-title">${hideOthers ? "Sichtbare Biere" : `Alle Biere (${beers.length})`}</h3>
        ${hideOthers ? `<span class="pill pill-terracotta">🙈 Geheim-Modus</span>` : ""}
      </div>

      ${hideOthers && hiddenCount > 0 ? `
        <div class="notice notice-amber" style="margin-bottom:12px;">
          🔒 <strong>${hiddenCount} ${hiddenCount === 1 ? "Bier" : "Biere"} der anderen Teilnehmer</strong> ${hiddenCount === 1 ? "bleibt" : "bleiben"} geheim, bis ${hiddenCount === 1 ? "es" : "sie"} im Tasting ausgelost ${hiddenCount === 1 ? "wird" : "werden"}!
          ${me.isAdmin ? `<div class="tiny muted" style="margin-top:4px;">Als Admin siehst du trotzdem alle Biere im Tab <strong>Admin → Gäste & Biere</strong>.</div>` : ""}
        </div>
      ` : ""}

      ${visibleBeers.length === 0 ? `
        <div class="empty-state">
          <div class="emoji">${hideOthers ? "🙈" : "🍺"}</div>
          <div>${hideOthers ? "Noch keine eigenen oder ausgelosten Biere sichtbar." : "Noch keine Biere eingetragen."}</div>
        </div>
      ` : `
        <div class="list">
          ${visibleBeers.map((b) => `
            <div class="list-item">
              ${b.imageData ? `<img src="${b.imageData}" alt="${esc(b.name)}" class="beer-thumb" data-lightbox-src="${b.imageData}" data-lightbox-cap="${esc(b.name)} (von ${esc(b.ownerName)})" />` : ""}
              <div class="item-main">
                <div class="item-title">${esc(b.name)}</div>
                <div class="item-meta">
                  Mitgebracht von <strong>${esc(b.ownerName)}</strong>
                  ${[b.brewery, b.style, b.abv].filter(Boolean).length ? " · " + [b.brewery, b.style, b.abv].filter(Boolean).map(esc).join(" · ") : ""}
                </div>
                ${b.notes ? `<div class="tiny muted" style="margin-top:4px;">„${esc(b.notes)}“</div>` : ""}
                ${b.drawOrder ? `<div style="margin-top:6px;"><span class="pill pill-green">Runde ${b.roundNumber} · Bier #${b.drawOrder}</span></div>` : ""}
              </div>
            </div>
          `).join("")}
        </div>
      `}
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Render: Live Tasting Phase
// ---------------------------------------------------------------------------

function renderAdminQuickBar() {
  const { drawSummary, activeBeer } = store.state;
  const remaining = drawSummary.remainingCount;
  return `
    <div class="card card-terracotta" style="padding: 14px 16px;">
      <div class="section-label">Admin-Schnellsteuerung</div>
      <div class="btn-row">
        ${remaining > 0 ? `
          <button type="button" id="quick-draw-btn" class="btn btn-primary" style="flex:1;">
            🎲 ${activeBeer ? "Nächstes Bier auslosen" : "Erstes Bier auslosen"} (${remaining} übrig)
          </button>
        ` : `
          <button type="button" id="quick-finish-btn" class="btn btn-primary" style="flex:1;">
            🏆 Alle Biere durch – Siegerehrung starten!
          </button>
        `}
      </div>
      ${activeBeer ? `
        <div class="tiny" style="margin-top:8px; color:#FFF3D4; font-weight:700;">
          Aktuell: ${activeBeer.voterCount} von ${activeBeer.eligibleVoterCount} Stimmen ·
          ${drawSummary.remainingInCurrentRound > 0
            ? `Noch ${drawSummary.remainingInCurrentRound} in Runde ${drawSummary.currentRound}.`
            : remaining > 0 ? `Nächster Zug startet Runde ${drawSummary.currentRound + 1}!` : "Alle Runden durch!"}
        </div>
      ` : ""}
    </div>
  `;
}

function renderLiveMain() {
  const { event, me, activeBeer, beers, criteria, drawSummary } = store.state;

  const targetBeer = store.selectedBeerIdForVote
    ? beers.find((b) => b.id === store.selectedBeerIdForVote && b.drawOrder != null) || activeBeer
    : activeBeer;

  const quickBar = me.isAdmin ? renderAdminQuickBar() : "";

  if (!targetBeer) {
    return `
      ${quickBar}
      <div class="card empty-state" style="padding: 40px 20px;">
        <div class="emoji">🎲</div>
        <h2 class="card-title" style="margin-bottom:8px;">Gleich geht's los!</h2>
        <p class="muted small" style="margin:0;">
          ${me.isAdmin
            ? "Klicke oben auf „Erstes Bier auslosen“, um Runde 1 zu starten!"
            : "Der Admin lost jeden Moment das erste Bier aus. Deine Ansicht aktualisiert sich automatisch in Echtzeit."}
        </p>
      </div>
    `;
  }

  const isViewingOlder = activeBeer && targetBeer.id !== activeBeer.id;
  const isOwnBeer = targetBeer.ownerId === me.id;
  const canVote = event.allowSelfRating || !isOwnBeer;
  const draft = getDraftForBeer(targetBeer.id);
  const serverRatings = store.state.myVotes?.[targetBeer.id]?.ratings || {};
  const alreadySaved = criteria.length > 0 && criteria.every((c) => Number(serverRatings[c.id]) >= 1);
  const allRated = criteria.length > 0 && criteria.every((c) => Number(draft.ratings[c.id]) >= 1 && Number(draft.ratings[c.id]) <= 5);

  let myAvg = null;
  if (allRated) {
    let wSum = 0;
    let wTot = 0;
    for (const c of criteria) {
      wSum += Number(draft.ratings[c.id]) * Number(c.weight || 1);
      wTot += Number(c.weight || 1);
    }
    myAvg = wTot > 0 ? (wSum / wTot).toFixed(2) : null;
  }

  const progressPct = targetBeer.eligibleVoterCount > 0
    ? Math.min(100, Math.round((targetBeer.voterCount / targetBeer.eligibleVoterCount) * 100))
    : 100;

  return `
    ${quickBar}

    ${isViewingOlder ? `
      <div class="notice notice-amber" style="display:flex; align-items:center; justify-content:space-between; gap:10px;">
        <span>Du bearbeitest gerade ein früheres Bier (#${targetBeer.drawOrder}).</span>
        <button type="button" id="back-to-active-btn" class="btn btn-secondary btn-sm">Zum aktuellen Bier</button>
      </div>
    ` : ""}

    <div class="card card-highlight hero-beer">
      <div class="pills">
        <span class="pill pill-terracotta">Runde ${targetBeer.roundNumber}</span>
        <span class="pill pill-amber">Bier #${targetBeer.drawOrder} von ${drawSummary.totalBeers}</span>
        ${alreadySaved ? `<span class="pill pill-green">✓ Bewertet</span>` : ""}
      </div>

      ${targetBeer.imageData ? `
        <img src="${targetBeer.imageData}" alt="${esc(targetBeer.name)}" class="hero-beer-photo"
          data-lightbox-src="${targetBeer.imageData}"
          data-lightbox-cap="${esc(targetBeer.name)} · von ${esc(targetBeer.ownerName)}" />
      ` : ""}

      <h1 class="hero-beer-name">${esc(targetBeer.name)}</h1>

      <div class="item-meta" style="font-size:0.92rem;">
        ${[targetBeer.brewery, targetBeer.style, targetBeer.abv].filter(Boolean).map(esc).join(" · ")}
      </div>

      <div class="owner-banner">
        <span>🍻</span>
        <span>Mitgebracht von <strong>${esc(targetBeer.ownerName)}</strong></span>
      </div>

      ${targetBeer.notes ? `<div class="quote-item" style="margin-top:10px;">„${esc(targetBeer.notes)}“</div>` : ""}

      <div class="progress-wrap">
        <div class="progress-header">
          <span>Abgegebene Bewertungen</span>
          <strong>${targetBeer.voterCount} / ${targetBeer.eligibleVoterCount}</strong>
        </div>
        <div class="progress-bar">
          <div class="progress-fill" style="width:${progressPct}%;"></div>
        </div>
      </div>
    </div>

    ${!canVote ? `
      <div class="card">
        <div class="notice notice-amber">
          🍺 <strong>Das ist dein eigenes Bier!</strong> Lehn dich zurück und genieße, während die anderen bewerten.
        </div>
      </div>
    ` : `
      <form id="vote-form" data-beer-id="${esc(targetBeer.id)}" class="card form-stack">
        <div class="card-header" style="margin-bottom:4px;">
          <h3 class="card-title">Deine Bewertung</h3>
          ${myAvg ? `<span class="score-pill">Ø ${myAvg} ★</span>` : `<span class="tiny muted">1–5 Sterne</span>`}
        </div>

        ${criteria.map((c) => {
          const val = Number(draft.ratings[c.id] || 0);
          return `
            <div class="criterion-card">
              <div class="criterion-head">
                <div>
                  <div class="criterion-name">${esc(c.name)} ${Number(c.weight) !== 1 ? `<span class="tiny muted">(${c.weight}×)</span>` : ""}</div>
                  ${c.description ? `<div class="criterion-desc">${esc(c.description)}</div>` : ""}
                </div>
                <div class="star-value">${val ? `${val} / 5` : "–"}</div>
              </div>
              <div class="star-row">
                <div class="stars" role="radiogroup" aria-label="${esc(c.name)}">
                  ${[1, 2, 3, 4, 5].map((s) => `
                    <button type="button"
                      class="star-btn ${val >= s ? "filled" : ""}"
                      data-rate-beer="${esc(targetBeer.id)}"
                      data-rate-crit="${esc(c.id)}"
                      data-rate-val="${s}"
                      aria-label="${s} Sterne für ${esc(c.name)}">★</button>
                  `).join("")}
                </div>
              </div>
            </div>
          `;
        }).join("")}

        <div class="field">
          <label for="vote-comment">Deine Verkostungsnotiz (optional)</label>
          <textarea id="vote-comment" data-comment-beer="${esc(targetBeer.id)}" placeholder="z. B. Schön hopfig, angenehme Bittere, erfrischend…">${esc(draft.comment || "")}</textarea>
        </div>

        <button type="submit" class="btn btn-primary btn-full" ${allRated ? "" : "disabled"}>
          ${alreadySaved ? "💾 Bewertung aktualisieren" : "✅ Bewertung abgeben"}
        </button>
      </form>
    `}
  `;
}

function renderLiveHistory() {
  const { beers, activeBeer, me, event, drawSummary } = store.state;
  const drawn = beers.filter((b) => b.drawOrder != null).sort((a, b) => b.drawOrder - a.drawOrder);

  return `
    <div class="card">
      <div class="card-header">
        <h3 class="card-title">Bisher ausgelost (${drawn.length} / ${drawSummary.totalBeers})</h3>
        <span class="pill pill-amber">${drawSummary.remainingCount} noch im Topf</span>
      </div>

      ${drawn.length === 0 ? `
        <div class="empty-state">
          <div class="emoji">⏳</div>
          <div>Es wurde noch kein Bier ausgelost.</div>
        </div>
      ` : `
        <div class="list">
          ${drawn.map((b) => {
            const isCurrent = activeBeer && activeBeer.id === b.id;
            const isOwn = b.ownerId === me.id;
            const canVote = event.allowSelfRating || !isOwn;
            return `
              <div class="list-item ${isCurrent ? "active-item" : ""}">
                ${b.imageData ? `<img src="${b.imageData}" alt="${esc(b.name)}" class="beer-thumb" data-lightbox-src="${b.imageData}" data-lightbox-cap="${esc(b.name)}" />` : ""}
                <div class="item-main">
                  <div class="pills" style="margin-bottom:5px;">
                    <span class="pill pill-terracotta">Runde ${b.roundNumber} · #${b.drawOrder}</span>
                    ${isCurrent ? `<span class="pill pill-green">Aktuell</span>` : ""}
                    ${b.userVoted ? `<span class="pill pill-green">✓ Bewertet</span>` : (canVote ? `<span class="pill">Offen</span>` : `<span class="pill">Dein Bier</span>`)}
                  </div>
                  <div class="item-title">${esc(b.name)}</div>
                  <div class="item-meta">von <strong>${esc(b.ownerName)}</strong>${b.brewery ? " · " + esc(b.brewery) : ""} · ${b.voterCount}/${b.eligibleVoterCount} Stimmen</div>
                </div>
                ${canVote ? `
                  <div class="item-actions">
                    <button type="button" class="btn btn-secondary btn-sm" data-open-vote="${esc(b.id)}">
                      ${b.userVoted ? "Ändern" : "Bewerten"}
                    </button>
                  </div>
                ` : ""}
              </div>
            `;
          }).join("")}
        </div>
      `}
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Render: Finished / Top-3 Siegerehrung
// ---------------------------------------------------------------------------

function renderPodiumSlot(place, medal, beer) {
  const label = place === 1 ? "1. Platz" : place === 2 ? "2. Platz" : "3. Platz";
  return `
    <div class="podium-slot">
      <div class="podium-card ${beer ? `place-${place} revealed` : "mystery"}">
        <div class="podium-medal">${medal}</div>
        ${beer ? `
          ${beer.imageData ? `<img src="${beer.imageData}" alt="${esc(beer.name)}" class="podium-photo" data-lightbox-src="${beer.imageData}" data-lightbox-cap="${place}. Platz: ${esc(beer.name)}" />` : ""}
          <div class="podium-beer">${esc(beer.name)}</div>
          <div class="podium-owner">von ${esc(beer.ownerName)}</div>
          <div class="podium-score">${beer.averageScore.toFixed(2)} ★</div>
          <div class="tiny muted">${beer.voterCount} ${beer.voterCount === 1 ? "Stimme" : "Stimmen"}</div>
        ` : `
          <div class="podium-beer muted">???</div>
          <div class="tiny muted">${label}</div>
        `}
      </div>
      <div class="podium-pedestal pedestal-${place}">${place}</div>
    </div>
  `;
}

function renderFinishedMain() {
  const { results, me } = store.state;
  if (!results) return "";

  const stage = results.revealStage;
  const vp = results.visiblePodium;

  const adminRevealCard = me.isAdmin ? `
    <div class="card card-terracotta">
      <div class="section-label">Admin · Siegerehrung steuern</div>
      <p class="small" style="margin: 0 0 10px; color:#FFF3D4;">
        Enthülle die Top 3 Schritt für Schritt – alle Handys aktualisieren sich live!
      </p>
      <div class="btn-row">
        ${stage < 1 && vp.podiumCount >= 3 ? `<button type="button" class="btn btn-primary" data-reveal-stage="1" style="flex:1;">🥉 Platz 3 enthüllen</button>` : ""}
        ${stage < 2 && vp.podiumCount >= 2 && (stage >= 1 || vp.podiumCount < 3) ? `<button type="button" class="btn btn-primary" data-reveal-stage="2" style="flex:1;">🥈 Platz 2 enthüllen</button>` : ""}
        ${stage < 3 && vp.podiumCount >= 1 && (stage >= 2 || vp.podiumCount < 2) ? `<button type="button" class="btn btn-primary" data-reveal-stage="3" style="flex:1;">🥇 Platz 1 enthüllen!</button>` : ""}
        ${stage === 3 ? `<button type="button" class="btn btn-primary" data-reveal-stage="4" style="flex:1;">📊 Komplette Rangliste & Details</button>` : ""}
        ${stage < 4 ? `<button type="button" class="btn btn-secondary btn-sm" data-reveal-stage="4">Alles sofort zeigen</button>` : ""}
        ${stage > 0 ? `<button type="button" class="btn btn-secondary btn-sm" data-reveal-stage="0">Zurücksetzen</button>` : ""}
      </div>
    </div>
  ` : "";

  if (results.totalRatedBeers === 0) {
    return `
      ${adminRevealCard}
      <div class="card empty-state">
        <div class="emoji">🍺</div>
        <h2 class="card-title">Noch keine Bewertungen vorhanden</h2>
        <p class="small muted">Es wurden noch keine Stimmen abgegeben.</p>
      </div>
    `;
  }

  return `
    ${adminRevealCard}

    <div class="card card-highlight">
      <div style="text-align:center;">
        <div class="section-label">🏆 Die 3 Siegerbiere</div>
        <h2 class="card-title" style="font-size:1.45rem;">
          ${stage === 0 ? "Trommelwirbel… gleich geht's los!" : stage < 3 ? "Spannung steigt…" : "Herzlichen Glückwunsch! 🍻"}
        </h2>
      </div>

      <div class="podium-stage">
        ${renderPodiumSlot(2, "🥈", vp.second)}
        ${renderPodiumSlot(1, "🥇", vp.first)}
        ${renderPodiumSlot(3, "🥉", vp.third)}
      </div>

      ${stage === 0 && !me.isAdmin ? `
        <p class="small muted" style="text-align:center; margin:10px 0 0;">
          Der Admin enthüllt gleich die Plätze 3, 2 und 1 live auf allen Bildschirmen!
        </p>
      ` : ""}
    </div>

    ${stage >= 4 ? `
      ${results.scouts.length > 0 ? `
        <div class="card">
          <div class="section-label">🎯 Bester Bier-Scout</div>
          <div class="list">
            ${results.scouts.slice(0, 3).map((s, idx) => `
              <div class="list-item">
                <div style="display:flex; align-items:center; gap:10px;">
                  <span class="rank-badge rank-${idx + 1}">${idx + 1}</span>
                  <div>
                    <div class="item-title">${esc(s.userName)}</div>
                    <div class="tiny muted">${s.ratedBeers} bewertete ${s.ratedBeers === 1 ? "Bier" : "Biere"}</div>
                  </div>
                </div>
                <div class="score-pill">${s.averageScore.toFixed(2)} ★</div>
              </div>
            `).join("")}
          </div>
        </div>
      ` : ""}

      ${results.categoryWinners.length > 0 ? `
        <div class="card">
          <div class="section-label">✨ Kategoriesieger</div>
          <div class="list">
            ${results.categoryWinners.map((cw) => `
              <div class="list-item">
                <div class="item-main">
                  <div class="tiny" style="color:var(--terracotta); font-weight:800;">${esc(cw.criterionName)}</div>
                  <div class="item-title">${esc(cw.beerName)}</div>
                  <div class="tiny muted">von ${esc(cw.ownerName)}</div>
                </div>
                <div class="score-pill">${cw.average.toFixed(2)} ★</div>
              </div>
            `).join("")}
          </div>
        </div>
      ` : ""}

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Komplette Rangliste</h3>
          <span class="pill pill-amber">${results.leaderboard.length} Biere</span>
        </div>
        <div class="list">
          ${results.leaderboard.map((b) => `
            <div class="list-item" style="flex-direction:column; gap:8px;">
              <div style="display:flex; justify-content:space-between; align-items:flex-start; width:100%; gap:10px;">
                <div style="display:flex; gap:10px; align-items:flex-start; min-width:0;">
                  <span class="rank-badge ${b.rank && b.rank <= 3 ? `rank-${b.rank}` : ""}">${b.rank ?? "–"}</span>
                  ${b.imageData ? `<img src="${b.imageData}" alt="${esc(b.name)}" class="beer-thumb" data-lightbox-src="${b.imageData}" data-lightbox-cap="${esc(b.name)}" />` : ""}
                  <div class="item-main">
                    <div class="item-title">${esc(b.name)}</div>
                    <div class="item-meta">
                      von <strong>${esc(b.ownerName)}</strong>
                      ${[b.brewery, b.style, b.abv].filter(Boolean).length ? " · " + [b.brewery, b.style, b.abv].filter(Boolean).map(esc).join(" · ") : ""}
                    </div>
                  </div>
                </div>
                <div style="text-align:right;">
                  <div class="score-pill">${b.hasVotes ? `${b.averageScore.toFixed(2)} ★` : "–"}</div>
                  <div class="tiny muted">${b.voterCount} ${b.voterCount === 1 ? "Stimme" : "Stimmen"}</div>
                </div>
              </div>

              ${b.hasVotes ? `
                <div class="breakdown-grid" style="width:100%;">
                  ${b.criteriaScores.map((cs) => `
                    <div class="breakdown-chip">
                      <span>${esc(cs.name)}</span>
                      <strong>${cs.average !== null ? cs.average.toFixed(1) : "–"}</strong>
                    </div>
                  `).join("")}
                </div>
              ` : ""}

              ${b.comments.length > 0 ? `
                <div style="width:100%;">
                  ${b.comments.map((cm) => `
                    <div class="quote-item"><strong>${esc(cm.userName)}:</strong> „${esc(cm.comment)}“</div>
                  `).join("")}
                </div>
              ` : ""}
            </div>
          `).join("")}
        </div>
      </div>
    ` : ""}
  `;
}

// ---------------------------------------------------------------------------
// Render: Improved Admin Command Center (4 Focused Sub-Tabs!)
// ---------------------------------------------------------------------------

function renderAdminControlSubTab() {
  const { event, participants, beers, drawSummary, activeBeer } = store.state;
  const inviteUrl = getInviteUrl();
  const drawnBeers = beers.filter((b) => b.drawOrder != null);

  return `
    <div class="card card-highlight">
      <div class="section-label">Live-Überblick</div>
      <div class="kpi-grid">
        <div class="kpi-tile">
          <div class="kpi-num">${participants.length}</div>
          <div class="kpi-label">Gäste</div>
        </div>
        <div class="kpi-tile">
          <div class="kpi-num">${drawSummary.totalBeers}</div>
          <div class="kpi-label">Biere</div>
        </div>
        <div class="kpi-tile">
          <div class="kpi-num">${drawSummary.drawnCount}/${drawSummary.totalBeers}</div>
          <div class="kpi-label">Ausgelost</div>
        </div>
        <div class="kpi-tile">
          <div class="kpi-num">${drawSummary.currentRound}</div>
          <div class="kpi-label">Runde</div>
        </div>
      </div>

      ${drawSummary.unequalBeerCounts && event.status === "registration" ? `
        <div class="notice notice-amber" style="margin-bottom:12px;">
          ℹ️ Hinweis: Einige Teilnehmer haben unterschiedlich viele Biere eingetragen. Die Auslosung bleibt trotzdem rundenweise fair.
        </div>
      ` : ""}

      <div class="btn-row">
        ${event.status === "registration" ? `
          <button type="button" id="admin-start-btn" class="btn btn-primary btn-full" ${beers.length < 1 ? "disabled" : ""}>
            🚀 Anmeldung schließen & Tasting starten
          </button>
        ` : ""}

        ${event.status === "live" ? `
          ${drawSummary.remainingCount > 0 ? `
            <button type="button" id="admin-draw-btn" class="btn btn-primary btn-full">
              🎲 Nächstes Bier auslosen (${drawSummary.remainingCount} übrig)
            </button>
          ` : ""}
          <button type="button" id="admin-finish-btn" class="btn btn-success" style="flex:1;">
            🏆 Siegerehrung starten
          </button>
          <button type="button" id="admin-reopen-reg-btn" class="btn btn-secondary">
            ↩ Anmeldung öffnen
          </button>
        ` : ""}

        ${event.status === "finished" ? `
          <button type="button" id="admin-back-live-btn" class="btn btn-secondary" style="flex:1;">
            ↩ Zurück zum Live-Tasting
          </button>
          <button type="button" id="export-csv-btn" class="btn btn-primary">📥 CSV</button>
          <button type="button" id="export-json-btn" class="btn btn-secondary">📥 JSON</button>
        ` : ""}
      </div>

      ${event.status === "live" && activeBeer ? `
        <div class="divider"></div>
        <div class="small" style="font-weight:800; margin-bottom:6px;">
          Stimmen für „${esc(activeBeer.name)}“ (${activeBeer.voterCount}/${activeBeer.eligibleVoterCount}):
        </div>
        <div class="pills">
          ${participants.filter((p) => p.canVoteActiveBeer).map((p) => `
            <span class="pill ${p.votedActiveBeer ? "pill-green" : ""}">
              ${p.votedActiveBeer ? "✓" : "⏳"} ${esc(p.name)}
            </span>
          `).join("")}
        </div>
      ` : ""}

      ${event.status === "live" && drawnBeers.length > 1 ? `
        <div class="divider"></div>
        <div class="field">
          <label for="admin-switch-active-beer">Aktives Bier wechseln (z. B. für Nachzügler)</label>
          <select id="admin-switch-active-beer">
            ${drawnBeers.map((b) => `
              <option value="${esc(b.id)}" ${activeBeer?.id === b.id ? "selected" : ""}>
                #${b.drawOrder} (Runde ${b.roundNumber}): ${esc(b.name)} – ${esc(b.ownerName)}
              </option>
            `).join("")}
          </select>
        </div>
      ` : ""}
    </div>

    <div class="card">
      <div class="card-header">
        <h3 class="card-title">Gäste in diese Runde einladen</h3>
        <button type="button" id="regen-code-btn" class="btn btn-ghost btn-sm">Neuer Code</button>
      </div>
      <div class="invite-box">
        <div class="qr-frame" id="qr-container" aria-label="QR-Code zum Beitreten"></div>
        <div class="code-badge">${esc(event.inviteCode)}</div>
        <input type="text" readonly value="${esc(inviteUrl)}" id="invite-url-input" style="text-align:center; font-size:0.82rem;" />
        <div class="btn-row" style="width:100%;">
          <button type="button" id="copy-invite-btn" class="btn btn-primary" style="flex:1;">📋 Link kopieren</button>
          ${navigator.share ? `<button type="button" id="share-invite-btn" class="btn btn-terracotta">📤 Teilen</button>` : ""}
        </div>
      </div>
    </div>
  `;
}

function renderAdminRulesSubTab() {
  const { event, criteria } = store.state;
  const editingCrit = store.editingCriterionId
    ? criteria.find((c) => c.id === store.editingCriterionId)
    : null;

  return `
    <div class="card card-highlight">
      <div class="card-header">
        <h3 class="card-title">Sichtbarkeit & Regeln</h3>
      </div>
      <form id="event-settings-form" class="form-stack">
        <div class="field">
          <label for="ev-title">Titel der Runde</label>
          <input id="ev-title" type="text" required value="${esc(event.title)}" />
        </div>
        <div class="field">
          <label for="ev-desc">Beschreibung / Treffpunkt</label>
          <textarea id="ev-desc">${esc(event.description)}</textarea>
        </div>

        <label class="checkbox-row">
          <input id="ev-hide-others" type="checkbox" ${event.hideOtherBeersBeforeDraw ? "checked" : ""} />
          <span class="small">
            <strong>🙈 Geheim-Modus:</strong> Teilnehmer sehen vor der Auslosung <strong>nicht</strong> die Biere der anderen (nur ihre eigenen + die Anzahl pro Person).
          </span>
        </label>

        <label class="checkbox-row">
          <input id="ev-self-rate" type="checkbox" ${event.allowSelfRating ? "checked" : ""} />
          <span class="small">Teilnehmer dürfen ihr eigenes Bier mitbewerten</span>
        </label>

        <button type="submit" class="btn btn-primary btn-full">💾 Einstellungen speichern</button>
      </form>
    </div>

    <div class="card">
      <div class="card-header">
        <h3 class="card-title">Bewertungsfaktoren (1–5 ★)</h3>
        <span class="pill pill-amber">${criteria.length} Faktoren</span>
      </div>
      <div class="list" style="margin-bottom:14px;">
        ${criteria.map((c, idx) => `
          <div class="list-item">
            <div class="item-main">
              <div class="item-title">
                ${esc(c.name)}
                ${Number(c.weight) !== 1 ? `<span class="pill pill-amber" style="margin-left:6px;">${c.weight}×</span>` : ""}
              </div>
              ${c.description ? `<div class="tiny muted">${esc(c.description)}</div>` : ""}
            </div>
            <div class="item-actions">
              ${idx > 0 ? `<button type="button" class="btn btn-ghost btn-sm" data-move-crit="${esc(c.id)}" data-dir="-1" title="Nach oben">↑</button>` : ""}
              ${idx < criteria.length - 1 ? `<button type="button" class="btn btn-ghost btn-sm" data-move-crit="${esc(c.id)}" data-dir="1" title="Nach unten">↓</button>` : ""}
              <button type="button" class="btn btn-secondary btn-sm" data-edit-crit="${esc(c.id)}">✏️</button>
              <button type="button" class="btn btn-danger btn-sm" data-delete-crit="${esc(c.id)}" ${criteria.length <= 1 ? "disabled" : ""}>🗑️</button>
            </div>
          </div>
        `).join("")}
      </div>

      <form id="criterion-form" data-crit-id="${editingCrit ? esc(editingCrit.id) : ""}" class="form-stack">
        <div class="section-label">${editingCrit ? "Faktor bearbeiten" : "Neuen Faktor hinzufügen"}</div>
        <div class="form-row">
          <div class="field">
            <label for="crit-name">Name *</label>
            <input id="crit-name" type="text" required value="${esc(editingCrit?.name || "")}" placeholder="z. B. Süffigkeit" />
          </div>
          <div class="field">
            <label for="crit-weight">Gewichtung</label>
            <select id="crit-weight">
              ${[0.5, 1.0, 1.5, 2.0, 3.0].map((w) => `
                <option value="${w}" ${Number(editingCrit?.weight ?? 1.0) === w ? "selected" : ""}>${w}× ${w === 1 ? "(Standard)" : ""}</option>
              `).join("")}
            </select>
          </div>
        </div>
        <div class="field">
          <label for="crit-desc">Kurze Erklärung (optional)</label>
          <input id="crit-desc" type="text" value="${esc(editingCrit?.description || "")}" placeholder="z. B. Wie gerne trinkt man ein zweites Glas?" />
        </div>
        <div class="btn-row">
          <button type="submit" class="btn btn-primary" style="flex:1;">
            ${editingCrit ? "💾 Faktor speichern" : "➕ Faktor hinzufügen"}
          </button>
          ${editingCrit ? `<button type="button" id="cancel-edit-crit" class="btn btn-secondary">Abbrechen</button>` : ""}
        </div>
      </form>
    </div>
  `;
}

function renderAdminPeopleSubTab() {
  const { event, participants, beers } = store.state;
  return `
    <div class="card">
      <div class="card-header">
        <h3 class="card-title">Teilnehmer (${participants.length})</h3>
      </div>
      <div class="list">
        ${participants.map((p) => `
          <div class="list-item">
            <div class="item-main">
              <div class="item-title">${p.isAdmin ? "👑 " : ""}${esc(p.name)}</div>
              <div class="tiny muted">${p.beerCount} Biere (${p.undrawnCount} noch offen)</div>
            </div>
            <div class="item-actions">
              <button type="button" class="btn btn-secondary btn-sm" data-reset-pin="${esc(p.id)}" data-user-name="${esc(p.name)}">🔑 PIN</button>
              ${!p.isAdmin ? `<button type="button" class="btn btn-danger btn-sm" data-delete-user="${esc(p.id)}" data-user-name="${esc(p.name)}">🗑️</button>` : ""}
            </div>
          </div>
        `).join("")}
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <h3 class="card-title">Alle Biere (Admin-Ansicht, ${beers.length})</h3>
      </div>
      ${beers.length === 0 ? `
        <div class="empty-state"><div class="emoji">🍺</div><div>Noch keine Biere eingetragen.</div></div>
      ` : `
        <div class="list">
          ${beers.map((b) => `
            <div class="list-item">
              ${b.imageData ? `<img src="${b.imageData}" alt="${esc(b.name)}" class="beer-thumb" data-lightbox-src="${b.imageData}" data-lightbox-cap="${esc(b.name)} (von ${esc(b.ownerName)})" />` : ""}
              <div class="item-main">
                <div class="item-title">${esc(b.name)}</div>
                <div class="item-meta">
                  von <strong>${esc(b.ownerName)}</strong>
                  ${[b.brewery, b.style, b.abv].filter(Boolean).length ? " · " + [b.brewery, b.style, b.abv].filter(Boolean).map(esc).join(" · ") : ""}
                </div>
                <div class="pills" style="margin-top:5px;">
                  ${b.drawOrder ? `<span class="pill pill-green">Runde ${b.roundNumber} · #${b.drawOrder}</span>` : (event.hideOtherBeersBeforeDraw ? `<span class="pill pill-terracotta">🙈 Vor anderen verborgen</span>` : `<span class="pill">Noch im Topf</span>`)}
                </div>
              </div>
              ${event.status !== "finished" ? `
                <div class="item-actions">
                  <button type="button" class="btn btn-danger btn-sm" data-delete-beer="${esc(b.id)}">🗑️</button>
                </div>
              ` : ""}
            </div>
          `).join("")}
        </div>
      `}
    </div>

    ${event.status !== "finished" ? `
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Bier für Teilnehmer nachtragen</h3>
        </div>
        ${renderBeerForm({
          beer: null,
          showOwnerSelect: true,
          formId: "admin-add-beer-form",
          isAdminForm: true,
        })}
      </div>
    ` : ""}
  `;
}

function renderAdminRoundsSubTab() {
  const { me } = store.state;
  const sessions = loadSessionsMap();
  const allTastings = store.tastingsList || [];

  return `
    <div class="card card-highlight">
      <div class="card-header">
        <div>
          <h3 class="card-title">Alle Tasting-Runden (${allTastings.length})</h3>
          <div class="tiny muted">Wechsle zwischen Runden oder starte eine neue unabhängige Runde</div>
        </div>
      </div>

      <div class="list" style="margin-bottom:14px;">
        ${allTastings.map((t) => {
          const isCurrent = t.id === store.currentTastingId;
          const badge = formatStatusBadge(t.status);
          const sess = sessions[t.id];
          return `
            <div class="list-item ${isCurrent ? "active-item" : ""}">
              <div class="item-main">
                <div class="pills" style="margin-bottom:4px;">
                  <span class="pill ${badge.cls}">${badge.label}</span>
                  ${isCurrent ? `<span class="pill pill-amber">Aktiv geöffnet</span>` : ""}
                  ${sess?.isAdmin ? `<span class="admin-badge">Admin</span>` : ""}
                </div>
                <div class="item-title">${esc(t.title)}</div>
                <div class="tiny muted">Code: <strong>${esc(t.inviteCode)}</strong> · Host: ${esc(t.adminName || "Admin")}</div>
              </div>
              <div class="item-actions">
                ${!isCurrent ? `<button type="button" class="btn btn-primary btn-sm" data-open-tasting="${esc(t.id)}">Wechseln</button>` : ""}
              </div>
            </div>
          `;
        }).join("")}
      </div>

      <button type="button" id="toggle-new-round-btn" class="btn btn-terracotta btn-full">
        ${store.showNewRoundModal ? "Formular schließen" : "➕ Neue unabhängige Tasting-Runde anlegen"}
      </button>

      ${store.showNewRoundModal ? `
        <div class="divider"></div>
        ${renderNewTastingForm({
          id: "admin-create-round-form",
          showCloneOption: true,
          defaultAdminName: me.name,
        })}
      ` : ""}
    </div>

    <div class="card">
      <div class="card-header">
        <h3 class="card-title">Wartung dieser Runde</h3>
      </div>
      <div class="form-stack">
        <button type="button" id="admin-reset-btn" class="btn btn-secondary btn-full">
          🔄 Testlauf zurücksetzen (Auslosung & Stimmen löschen)
        </button>
        <p class="tiny muted" style="margin:-4px 0 4px;">
          Behält alle Teilnehmer, Biere und Bewertungsfaktoren dieser Runde.
        </p>
        <button type="button" id="admin-delete-round-btn" class="btn btn-danger btn-full">
          🗑️ Diese komplette Runde dauerhaft löschen
        </button>
      </div>
    </div>
  `;
}

function renderAdminTab() {
  const subTabs = [
    { id: "control", icon: "🎛️", label: "Steuerung" },
    { id: "rules", icon: "⚙️", label: "Regeln" },
    { id: "people", icon: "👥", label: "Gäste/Biere" },
    { id: "rounds", icon: "🗂️", label: "Runden" },
  ];

  let content = "";
  if (store.adminSubTab === "control") content = renderAdminControlSubTab();
  else if (store.adminSubTab === "rules") content = renderAdminRulesSubTab();
  else if (store.adminSubTab === "people") content = renderAdminPeopleSubTab();
  else content = renderAdminRoundsSubTab();

  return `
    <div class="admin-subnav">
      ${subTabs.map((st) => `
        <button type="button" class="${store.adminSubTab === st.id ? "active" : ""}" data-admin-sub="${st.id}">
          <span class="sub-icon">${st.icon}</span>
          <span>${st.label}</span>
        </button>
      `).join("")}
    </div>
    ${content}
  `;
}

// ---------------------------------------------------------------------------
// Master Render
// ---------------------------------------------------------------------------

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  if (store.connectionError) {
    root.className = "app-shell no-nav";
    root.innerHTML = renderConnectionError();
    return;
  }

  if (store.needsFirebaseConfig && !store.backend) {
    root.className = "app-shell no-nav";
    root.innerHTML = renderFirebaseSetupGuide();
    document.getElementById("start-demo-btn")?.addEventListener("click", startDemoMode);
    return;
  }

  // No tasting opened -> show Multi-Tasting Hub!
  if (!store.currentTastingId || !store.state) {
    root.className = "app-shell no-nav";
    root.innerHTML = renderHubScreen();
    bindEvents();
    return;
  }

  // Tasting opened, but user not logged into this tasting yet
  if (!store.state.me) {
    root.className = "app-shell no-nav";
    root.innerHTML = renderAuthScreen();
    bindEvents();
    return;
  }

  if (store.activeTab === "admin" && !store.state.me.isAdmin) {
    store.activeTab = "main";
  }

  root.className = "app-shell";
  const status = store.state.event.status;

  let bodyHtml = "";
  if (store.activeTab === "admin") {
    bodyHtml = renderAdminTab();
  } else if (status === "registration") {
    bodyHtml = store.activeTab === "main"
      ? renderRegistrationMain()
      : renderAllBeersAndParticipants();
  } else if (status === "live") {
    bodyHtml = store.activeTab === "main"
      ? renderLiveMain()
      : renderLiveHistory();
  } else {
    bodyHtml = store.activeTab === "main"
      ? renderFinishedMain()
      : renderAllBeersAndParticipants();
  }

  root.innerHTML = `
    ${renderHeader()}
    <main class="main-content">${bodyHtml}</main>
    ${renderBottomNav()}
  `;

  if (store.activeTab === "admin" && store.adminSubTab === "control") {
    const qrBox = document.getElementById("qr-container");
    if (qrBox) renderQrInto(qrBox, getInviteUrl());
  }

  bindEvents();
}

// ---------------------------------------------------------------------------
// Event Binding
// ---------------------------------------------------------------------------

function bindEvents() {
  const b = store.backend;
  const me = store.state?.me;

  // Replay intro
  document.getElementById("replay-intro-btn")?.addEventListener("click", () => {
    showIntroVideo({ force: true });
  });

  // Back to Hub
  document.getElementById("back-to-hub-btn")?.addEventListener("click", () => {
    leaveToHub();
  });

  // Lightbox triggers on all beer photos
  document.querySelectorAll("[data-lightbox-src]").forEach((el) => {
    el.addEventListener("click", () => {
      openLightbox(el.dataset.lightboxSrc, el.dataset.lightboxCap || "");
    });
  });

  // Hub: Join by code
  document.getElementById("hub-join-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = document.getElementById("hub-join-code").value.trim().toUpperCase();
    const match = b.findTastingByInviteCode(code);
    if (!match) {
      toast(`Keine Runde mit dem Code „${code}“ gefunden.`, "error");
      return;
    }
    store.authMode = "register";
    await enterTasting(match.id, { joinCode: code });
  });

  // Hub: Toggle create form
  document.getElementById("toggle-hub-create")?.addEventListener("click", () => {
    store.hubCreateOpen = !store.hubCreateOpen;
    render();
  });

  // Hub / Admin: Open any tasting
  document.querySelectorAll("[data-open-tasting]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await enterTasting(btn.dataset.openTasting);
    });
  });

  // Create new tasting (from Hub OR from Admin Runden tab)
  const bindCreateTastingForm = (formId, allowClone) => {
    const form = document.getElementById(formId);
    if (!form) return;
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const cloneChecked = allowClone && form.querySelector("#new-clone-criteria")?.checked;
        const res = await b.createTasting({
          title: form.querySelector("#new-title").value,
          description: form.querySelector("#new-desc").value,
          adminName: form.querySelector("#new-admin-name").value,
          adminPin: form.querySelector("#new-admin-pin").value,
          allowSelfRating: form.querySelector("#new-self-rate").checked,
          hideOtherBeersBeforeDraw: form.querySelector("#new-hide-others").checked,
          cloneCriteria: cloneChecked ? store.state?.criteria : null,
        });
        saveSessionForTasting(res.tastingId, {
          userId: res.userId,
          name: res.name,
          isAdmin: true,
          title: res.title,
        });
        store.hubCreateOpen = false;
        store.showNewRoundModal = false;
        toast(`Runde „${res.title}“ erstellt! 🍻`, "success");
        await enterTasting(res.tastingId);
        store.activeTab = "admin";
        store.adminSubTab = "control";
        render();
      } catch (err) {
        toast(err.message, "error");
      }
    });
  };
  bindCreateTastingForm("create-tasting-form", false);
  bindCreateTastingForm("admin-create-round-form", true);

  // Auth toggle
  document.querySelectorAll("[data-auth-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      store.authMode = btn.dataset.authMode;
      render();
    });
  });

  // Register inside tasting
  document.getElementById("register-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const res = await b.registerParticipant({
        inviteCode: document.getElementById("reg-code").value,
        name: document.getElementById("reg-name").value,
        pin: document.getElementById("reg-pin").value,
      });
      saveSessionForTasting(store.currentTastingId, {
        userId: res.userId,
        name: res.name,
        isAdmin: false,
        title: store.state.event.title,
      });
      toast(`Willkommen, ${res.name}!`, "success");
      handleRoomSnapshot(b.getRawSnapshot());
    } catch (err) {
      toast(err.message, "error");
    }
  });

  // Login inside tasting
  document.getElementById("login-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const res = await b.login({
        name: document.getElementById("login-name").value,
        pin: document.getElementById("login-pin").value,
      });
      saveSessionForTasting(store.currentTastingId, {
        userId: res.userId,
        name: res.name,
        isAdmin: res.isAdmin,
        title: store.state.event.title,
      });
      toast(`Schön, dass du wieder da bist, ${res.name}!`, "success");
      handleRoomSnapshot(b.getRawSnapshot());
    } catch (err) {
      toast(err.message, "error");
    }
  });

  // Logout from current tasting
  document.getElementById("logout-btn")?.addEventListener("click", () => {
    removeSessionForTasting(store.currentTastingId);
    store.draftVotes = {};
    store.dirtyBeerIds.clear();
    store.activeTab = "main";
    handleRoomSnapshot(b.getRawSnapshot());
  });

  // Bottom navigation
  document.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      store.activeTab = btn.dataset.tab;
      render();
      window.scrollTo({ top: 0, behavior: "instant" });
    });
  });

  // Admin sub-tabs
  document.querySelectorAll("[data-admin-sub]").forEach((btn) => {
    btn.addEventListener("click", () => {
      store.adminSubTab = btn.dataset.adminSub;
      render();
    });
  });

  // Beer Photo Upload & Remove (updates preview in-place so typed form text is never lost!)
  const updatePhotoPreviewInPlace = (boxEl, dataUrl, isAdmin) => {
    if (!boxEl) return;
    const isAdminAttr = isAdmin ? "1" : "0";
    boxEl.innerHTML = `
      ${dataUrl
        ? `<img src="${dataUrl}" alt="Vorschau" class="photo-preview" data-lightbox-src="${dataUrl}" data-lightbox-cap="Vorschau" />`
        : `<div class="photo-placeholder">📷</div>`}
      <div style="flex:1; display:flex; flex-direction:column; gap:6px;">
        <label class="btn btn-secondary btn-sm" style="width:fit-content; margin:0;">
          ${dataUrl ? "🔄 Foto ändern" : "📷 Foto wählen / knipsen"}
          <input type="file" accept="image/*" class="beer-photo-input" data-admin-photo="${isAdminAttr}" style="display:none;" />
        </label>
        <div class="tiny muted">Wird automatisch fürs Handy optimiert.</div>
        ${dataUrl ? `<button type="button" class="btn btn-ghost btn-sm remove-photo-btn" data-admin-photo="${isAdminAttr}" style="width:fit-content; padding:2px 6px; color:var(--red);">✕ Foto entfernen</button>` : ""}
      </div>
    `;
    bindPhotoInputs(boxEl);
    boxEl.querySelectorAll("[data-lightbox-src]").forEach((el) => {
      el.addEventListener("click", () => openLightbox(el.dataset.lightboxSrc, el.dataset.lightboxCap || ""));
    });
  };

  const bindPhotoInputs = (scope = document) => {
    scope.querySelectorAll(".beer-photo-input").forEach((input) => {
      input.addEventListener("change", async () => {
        const file = input.files?.[0];
        if (!file) return;
        const isAdmin = input.dataset.adminPhoto === "1";
        const boxEl = input.closest(".photo-upload-box");
        try {
          toast("Bild wird optimiert…", "info");
          const { dataUrl, sizeKb } = await compressBeerImage(file);
          if (isAdmin) store.pendingAdminBeerImage = dataUrl;
          else store.pendingBeerImage = dataUrl;
          toast(`Foto bereit (${sizeKb} KB) 📷`, "success");
          updatePhotoPreviewInPlace(boxEl, dataUrl, isAdmin);
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });

    scope.querySelectorAll(".remove-photo-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const isAdmin = btn.dataset.adminPhoto === "1";
        const boxEl = btn.closest(".photo-upload-box");
        if (isAdmin) store.pendingAdminBeerImage = "";
        else store.pendingBeerImage = "";
        updatePhotoPreviewInPlace(boxEl, "", isAdmin);
      });
    });
  };
  bindPhotoInputs(document);

  // Add / Edit Beer forms
  const bindAddBeer = (formId) => {
    const form = document.getElementById(formId);
    if (!form) return;
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const isAdminForm = form.dataset.isAdminForm === "1";
      const ownerSel = form.querySelector(`#${formId}-owner`);
      const imageData = isAdminForm ? store.pendingAdminBeerImage : (store.pendingBeerImage || "");
      try {
        await b.createBeer(me, {
          name: form.querySelector(`#${formId}-name`).value,
          brewery: form.querySelector(`#${formId}-brewery`).value,
          style: form.querySelector(`#${formId}-style`).value,
          abv: form.querySelector(`#${formId}-abv`).value,
          notes: form.querySelector(`#${formId}-notes`).value,
          imageData,
          ownerId: ownerSel ? ownerSel.value : null,
        });
        if (isAdminForm) store.pendingAdminBeerImage = "";
        else store.pendingBeerImage = undefined;
        toast("Bier angemeldet! 🍺", "success");
        render();
      } catch (err) {
        toast(err.message, "error");
      }
    });
  };
  bindAddBeer("add-beer-form");
  bindAddBeer("admin-add-beer-form");

  const editBeerForm = document.getElementById("edit-beer-form");
  if (editBeerForm) {
    editBeerForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await b.updateBeer(me, editBeerForm.dataset.beerId, {
          name: editBeerForm.querySelector("#edit-beer-form-name").value,
          brewery: editBeerForm.querySelector("#edit-beer-form-brewery").value,
          style: editBeerForm.querySelector("#edit-beer-form-style").value,
          abv: editBeerForm.querySelector("#edit-beer-form-abv").value,
          notes: editBeerForm.querySelector("#edit-beer-form-notes").value,
          imageData: store.pendingBeerImage,
        });
        store.editingBeerId = null;
        store.pendingBeerImage = undefined;
        toast("Bier aktualisiert!", "success");
        render();
      } catch (err) {
        toast(err.message, "error");
      }
    });
  }

  document.getElementById("cancel-edit-beer")?.addEventListener("click", () => {
    store.editingBeerId = null;
    store.pendingBeerImage = undefined;
    render();
  });

  document.querySelectorAll("[data-edit-beer]").forEach((btn) => {
    btn.addEventListener("click", () => {
      store.editingBeerId = btn.dataset.editBeer;
      store.pendingBeerImage = undefined;
      render();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  });

  document.querySelectorAll("[data-delete-beer]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("Dieses Bier wirklich löschen?")) return;
      try {
        await b.deleteBeer(me, btn.dataset.deleteBeer);
        toast("Bier entfernt.", "info");
      } catch (err) {
        toast(err.message, "error");
      }
    });
  });

  // Star ratings
  document.querySelectorAll("[data-rate-beer]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const beerId = btn.dataset.rateBeer;
      const critId = btn.dataset.rateCrit;
      const val = Number(btn.dataset.rateVal);
      const draft = getDraftForBeer(beerId);
      draft.ratings[critId] = val;
      store.dirtyBeerIds.add(beerId);
      render();
    });
  });

  const commentInput = document.getElementById("vote-comment");
  if (commentInput) {
    commentInput.addEventListener("input", () => {
      const beerId = commentInput.dataset.commentBeer;
      const draft = getDraftForBeer(beerId);
      draft.comment = commentInput.value;
      store.dirtyBeerIds.add(beerId);
    });
  }

  const voteForm = document.getElementById("vote-form");
  if (voteForm) {
    voteForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const beerId = voteForm.dataset.beerId;
      const draft = getDraftForBeer(beerId);
      try {
        await b.submitVote(me, beerId, {
          ratings: draft.ratings,
          comment: draft.comment || "",
        });
        store.dirtyBeerIds.delete(beerId);
        toast("Bewertung gespeichert! ⭐", "success");
      } catch (err) {
        toast(err.message, "error");
      }
    });
  }

  document.querySelectorAll("[data-open-vote]").forEach((btn) => {
    btn.addEventListener("click", () => {
      store.selectedBeerIdForVote = btn.dataset.openVote;
      store.activeTab = "main";
      render();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  });

  document.getElementById("back-to-active-btn")?.addEventListener("click", () => {
    store.selectedBeerIdForVote = null;
    render();
  });

  // Admin: Start / Draw / Switch Active / Finish / Reveal
  const handleDrawNext = async () => {
    try {
      await b.drawNextBeer(me);
      store.selectedBeerIdForVote = null;
      store.activeTab = "main";
      render();
    } catch (err) {
      toast(err.message, "error");
    }
  };

  const handleFinish = async () => {
    if (!confirm("Tasting beenden und zur Siegerehrung wechseln?")) return;
    try {
      await b.finishTasting(me);
      store.activeTab = "main";
      toast("Siegerehrung bereit! 🏆", "success");
    } catch (err) {
      toast(err.message, "error");
    }
  };

  document.getElementById("quick-draw-btn")?.addEventListener("click", handleDrawNext);
  document.getElementById("admin-draw-btn")?.addEventListener("click", handleDrawNext);
  document.getElementById("quick-finish-btn")?.addEventListener("click", handleFinish);
  document.getElementById("admin-finish-btn")?.addEventListener("click", handleFinish);

  document.getElementById("admin-switch-active-beer")?.addEventListener("change", async (e) => {
    try {
      await b.setActiveBeer(me, e.target.value);
      toast("Aktives Bier gewechselt.", "info");
    } catch (err) {
      toast(err.message, "error");
    }
  });

  document.getElementById("admin-start-btn")?.addEventListener("click", async () => {
    try {
      await b.startTasting(me);
      store.activeTab = "main";
      toast("Tasting gestartet! Jetzt das erste Bier auslosen.", "success");
    } catch (err) {
      toast(err.message, "error");
    }
  });

  document.getElementById("admin-reopen-reg-btn")?.addEventListener("click", async () => {
    try {
      await b.reopenRegistration(me);
      toast("Anmeldung wieder geöffnet.", "info");
    } catch (err) {
      toast(err.message, "error");
    }
  });

  document.getElementById("admin-back-live-btn")?.addEventListener("click", async () => {
    try {
      await b.startTasting(me);
      store.activeTab = "main";
      toast("Zurück im Live-Tasting.", "info");
    } catch (err) {
      toast(err.message, "error");
    }
  });

  document.querySelectorAll("[data-reveal-stage]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await b.setRevealStage(me, Number(btn.dataset.revealStage));
      } catch (err) {
        toast(err.message, "error");
      }
    });
  });

  // Export CSV / JSON
  document.getElementById("export-csv-btn")?.addEventListener("click", () => {
    if (!store.state?.fullResults) return;
    const csv = buildCsvExport(store.state.fullResults, store.state.criteria);
    downloadFile("biertasting-ergebnisse.csv", csv, "text/csv;charset=utf-8");
    toast("CSV heruntergeladen!", "success");
  });

  document.getElementById("export-json-btn")?.addEventListener("click", () => {
    if (!store.state?.fullResults) return;
    const json = JSON.stringify(
      { event: store.state.event.title, exportedAt: new Date().toISOString(), results: store.state.fullResults },
      null,
      2
    );
    downloadFile("biertasting-ergebnisse.json", json, "application/json;charset=utf-8");
    toast("JSON heruntergeladen!", "success");
  });

  // Invite copy / share / regen
  document.getElementById("copy-invite-btn")?.addEventListener("click", async () => {
    const url = getInviteUrl();
    try {
      await navigator.clipboard.writeText(url);
      toast("Einladungslink kopiert! 📋", "success");
    } catch (_) {
      const input = document.getElementById("invite-url-input");
      if (input) {
        input.select();
        document.execCommand("copy");
        toast("Einladungslink kopiert!", "success");
      }
    }
  });

  document.getElementById("share-invite-btn")?.addEventListener("click", async () => {
    try {
      await navigator.share({
        title: `HopfenRunde – ${store.state.event.title}`,
        text: `Tritt unserem Biertasting „${store.state.event.title}“ bei (Code: ${store.state.event.inviteCode}):`,
        url: getInviteUrl(),
      });
    } catch (_) {}
  });

  document.getElementById("regen-code-btn")?.addEventListener("click", async () => {
    if (!confirm("Einen neuen Einladungs-Code erstellen?")) return;
    try {
      await b.updateEvent(me, { regenerateInvite: true });
      toast("Neuer Einladungs-Code erstellt.", "success");
    } catch (err) {
      toast(err.message, "error");
    }
  });

  // Criteria CRUD
  const critForm = document.getElementById("criterion-form");
  if (critForm) {
    critForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const cid = critForm.dataset.critId;
      const data = {
        name: document.getElementById("crit-name").value,
        description: document.getElementById("crit-desc").value,
        weight: Number(document.getElementById("crit-weight").value),
      };
      try {
        if (cid) {
          await b.updateCriterion(me, cid, data);
          store.editingCriterionId = null;
          toast("Faktor aktualisiert.", "success");
          render();
        } else {
          await b.addCriterion(me, data);
          toast("Faktor hinzugefügt.", "success");
        }
      } catch (err) {
        toast(err.message, "error");
      }
    });
  }

  document.getElementById("cancel-edit-crit")?.addEventListener("click", () => {
    store.editingCriterionId = null;
    render();
  });

  document.querySelectorAll("[data-edit-crit]").forEach((btn) => {
    btn.addEventListener("click", () => {
      store.editingCriterionId = btn.dataset.editCrit;
      render();
    });
  });

  document.querySelectorAll("[data-delete-crit]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("Diesen Bewertungsfaktor wirklich löschen?")) return;
      try {
        await b.deleteCriterion(me, btn.dataset.deleteCrit);
        toast("Faktor gelöscht.", "info");
      } catch (err) {
        toast(err.message, "error");
      }
    });
  });

  document.querySelectorAll("[data-move-crit]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const cid = btn.dataset.moveCrit;
      const dir = Number(btn.dataset.dir);
      const ids = store.state.criteria.map((c) => c.id);
      const idx = ids.indexOf(cid);
      const swapIdx = idx + dir;
      if (idx < 0 || swapIdx < 0 || swapIdx >= ids.length) return;
      [ids[idx], ids[swapIdx]] = [ids[swapIdx], ids[idx]];
      try {
        await b.reorderCriteria(me, ids);
      } catch (err) {
        toast(err.message, "error");
      }
    });
  });

  // Participants
  document.querySelectorAll("[data-reset-pin]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const newPin = prompt(`Neue PIN für ${btn.dataset.userName} (mind. 4 Zeichen):`);
      if (!newPin) return;
      try {
        await b.resetUserPin(me, btn.dataset.resetPin, newPin);
        toast(`PIN für ${btn.dataset.userName} wurde geändert.`, "success");
      } catch (err) {
        toast(err.message, "error");
      }
    });
  });

  document.querySelectorAll("[data-delete-user]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm(`${btn.dataset.userName} und alle zugehörigen Biere & Bewertungen wirklich entfernen?`)) return;
      try {
        await b.deleteParticipant(me, btn.dataset.deleteUser);
        toast(`${btn.dataset.userName} wurde entfernt.`, "info");
      } catch (err) {
        toast(err.message, "error");
      }
    });
  });

  // Event settings (includes Geheim-Modus!)
  document.getElementById("event-settings-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await b.updateEvent(me, {
        title: document.getElementById("ev-title").value,
        description: document.getElementById("ev-desc").value,
        allowSelfRating: document.getElementById("ev-self-rate").checked,
        hideOtherBeersBeforeDraw: document.getElementById("ev-hide-others").checked,
      });
      toast("Einstellungen gespeichert!", "success");
    } catch (err) {
      toast(err.message, "error");
    }
  });

  // Admin: Toggle new round modal
  document.getElementById("toggle-new-round-btn")?.addEventListener("click", () => {
    store.showNewRoundModal = !store.showNewRoundModal;
    render();
  });

  // Dry-run reset
  document.getElementById("admin-reset-btn")?.addEventListener("click", async () => {
    if (!confirm("Wirklich alle Auslosungen & Bewertungen dieser Runde zurücksetzen?")) return;
    try {
      await b.resetTasting(me);
      store.draftVotes = {};
      store.dirtyBeerIds.clear();
      store.selectedBeerIdForVote = null;
      store.lastActiveBeerId = null;
      store.lastRevealStage = 0;
      toast("Testlauf zurückgesetzt!", "success");
    } catch (err) {
      toast(err.message, "error");
    }
  });

  // Delete entire round
  document.getElementById("admin-delete-round-btn")?.addEventListener("click", async () => {
    if (!confirm(`Die komplette Runde „${store.state.event.title}“ inklusive aller Biere und Stimmen unwiderruflich löschen?`)) return;
    try {
      const delId = store.currentTastingId;
      await b.deleteTasting(me, delId);
      removeSessionForTasting(delId);
      toast("Runde gelöscht.", "info");
      leaveToHub();
    } catch (err) {
      toast(err.message, "error");
    }
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function routeInitialView() {
  const tParam = getQueryParam("t");
  const joinParam = getQueryParam("join").toUpperCase();

  if (tParam) {
    const exists = store.tastingsList.some((t) => t.id === tParam);
    if (exists) {
      if (joinParam) store.authMode = "register";
      await enterTasting(tParam, { joinCode: joinParam || null });
      return;
    }
  }

  if (joinParam) {
    const match = store.backend.findTastingByInviteCode(joinParam);
    if (match) {
      store.authMode = "register";
      await enterTasting(match.id, { joinCode: joinParam });
      return;
    }
  }

  // Otherwise stay on the Multi-Tasting Hub!
  // If zero tastings exist yet, open the "Neue Runde" form automatically so the user can start immediately.
  if (store.tastingsList.length === 0) {
    store.hubCreateOpen = true;
  }
  render();
}

async function startDemoMode() {
  store.needsFirebaseConfig = false;
  store.backend = new LocalDemoBackend();
  store.backend.onTastingsChange((list) => {
    store.tastingsList = list;
    if (!store.currentTastingId || store.activeTab === "admin") render();
  });
  store.backend.onChange(handleRoomSnapshot);
  await store.backend.connect();
  store.tastingsList = store.backend.getTastings();
  await routeInitialView();
}

async function init() {
  initLightbox();
  showIntroVideo({ force: false });

  if (getQueryParam("demo") === "1") {
    await startDemoMode();
    return;
  }

  if (!isFirebaseConfigured()) {
    store.needsFirebaseConfig = true;
    render();
    return;
  }

  store.backend = new FirestoreBackend(firebaseConfig);
  store.backend.onTastingsChange((list) => {
    store.tastingsList = list;
    if (!store.currentTastingId || (store.activeTab === "admin" && store.adminSubTab === "rounds")) {
      render();
    }
  });
  store.backend.onChange(handleRoomSnapshot);
  store.backend.onError((err) => {
    store.connectionError = err?.message || "Unbekannter Firestore-Fehler.";
    render();
  });

  try {
    await store.backend.connect();
    store.tastingsList = store.backend.getTastings();
    await routeInitialView();
  } catch (err) {
    store.connectionError = err?.message || "Verbindung zu Firebase fehlgeschlagen.";
    render();
  }
}

init();
