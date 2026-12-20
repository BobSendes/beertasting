(() => {
  const TOKEN_KEY = "hopfenrunde_token";

  const store = {
    state: null,
    activeTab: "main", // 'main' | 'secondary' | 'admin'
    authMode: "register", // 'register' | 'login'
    editingBeerId: null,
    editingCriterionId: null,
    selectedBeerIdForVote: null, // null -> follows event.active_beer_id
    draftVotes: {}, // beerId -> { ratings: { cid: stars }, comment: str }
    dirtyBeerIds: new Set(),
    sse: null,
    lastRevealStage: 0,
    lastActiveBeerId: null,
  };

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getQueryJoinCode() {
    const params = new URLSearchParams(window.location.search);
    return (params.get("join") || "").trim().toUpperCase();
  }

  function getInviteUrl() {
    const code = store.state?.event?.invite_code || "";
    return `${window.location.origin}/?join=${encodeURIComponent(code)}`;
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

  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    const token = localStorage.getItem(TOKEN_KEY);
    if (token) headers["X-Session-Token"] = token;
    if (options.body && typeof options.body === "object") {
      headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(options.body);
    }
    const res = await fetch(path, { ...options, headers });
    const contentType = res.headers.get("content-type") || "";
    const data = contentType.includes("application/json")
      ? await res.json()
      : await res.text();
    if (!res.ok) {
      const msg = (data && data.detail) || "Es ist ein Fehler aufgetreten.";
      throw new Error(msg);
    }
    return data;
  }

  // ---------------------------------------------------------------------------
  // Confetti (for Top-3 Podium / 1st Place Reveal!)
  // ---------------------------------------------------------------------------

  let confettiAnim = null;
  function launchConfetti() {
    const canvas = document.getElementById("confetti-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;

    const colors = ["#fbbf24", "#f59e0b", "#fde047", "#ffffff", "#fb923c", "#34d399"];
    const pieces = Array.from({ length: 130 }, () => ({
      x: Math.random() * canvas.width,
      y: -20 - Math.random() * canvas.height * 0.45,
      w: 6 + Math.random() * 7,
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
  // State Sync & SSE
  // ---------------------------------------------------------------------------

  function syncDraftVotesFromServer(state) {
    if (!state || !state.my_votes) return;
    for (const [beerIdStr, voteData] of Object.entries(state.my_votes)) {
      const bid = Number(beerIdStr);
      if (!store.dirtyBeerIds.has(bid)) {
        const ratingsCopy = {};
        for (const [cid, stars] of Object.entries(voteData.ratings || {})) {
          ratingsCopy[Number(cid)] = Number(stars);
        }
        store.draftVotes[bid] = {
          ratings: ratingsCopy,
          comment: voteData.comment || "",
        };
      }
    }
  }

  async function refreshState({ silent = true } = {}) {
    try {
      const prevStatus = store.state?.event?.status;
      const next = await api("/api/state");
      store.state = next;
      syncDraftVotesFromServer(next);

      // Reset tab cleanly on phase transitions
      const newStatus = next.event?.status;
      if (prevStatus && newStatus && prevStatus !== newStatus) {
        store.activeTab = "main";
        store.selectedBeerIdForVote = null;
      }

      // If new beer was drawn, auto-focus it
      const newActiveId = next.event?.active_beer_id || null;
      if (newActiveId && newActiveId !== store.lastActiveBeerId) {
        if (store.lastActiveBeerId !== null && newStatus === "live") {
          const activeBeer = next.active_beer;
          if (activeBeer) {
            toast(`🎲 Runde ${activeBeer.round_number}: ${activeBeer.name} (von ${activeBeer.owner_name})`);
          }
          store.selectedBeerIdForVote = null;
        }
        store.lastActiveBeerId = newActiveId;
      }

      // Celebrate when 1st place (stage >= 3) is revealed!
      const stage = next.event?.reveal_stage || 0;
      if (newStatus === "finished" && stage >= 3 && store.lastRevealStage < 3) {
        launchConfetti();
      }
      store.lastRevealStage = stage;

      render();
    } catch (err) {
      if (!silent) toast(err.message, "error");
    }
  }

  function connectSSE() {
    if (store.sse) {
      store.sse.close();
      store.sse = null;
    }
    const es = new EventSource("/api/stream");
    es.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type && msg.type !== "connected") {
          refreshState({ silent: true });
        }
      } catch (_) {
        // ignore keepalive parse errors
      }
    };
    es.onerror = () => {
      // Browser auto-reconnects EventSource, also gently poll after reconnect
    };
    store.sse = es;
  }

  // ---------------------------------------------------------------------------
  // Draft vote helper
  // ---------------------------------------------------------------------------

  function getDraftForBeer(beerId) {
    if (!store.draftVotes[beerId]) {
      const serverVote = store.state?.my_votes?.[beerId];
      const ratings = {};
      if (serverVote?.ratings) {
        for (const [k, v] of Object.entries(serverVote.ratings)) {
          ratings[Number(k)] = Number(v);
        }
      }
      store.draftVotes[beerId] = {
        ratings,
        comment: serverVote?.comment || "",
      };
    }
    return store.draftVotes[beerId];
  }

  // ---------------------------------------------------------------------------
  // Render: Setup Screen (First Launch)
  // ---------------------------------------------------------------------------

  function renderSetupScreen() {
    return `
      <main class="main-content" style="justify-content:center; padding-top: 28px;">
        <div style="text-align:center; margin-bottom: 6px;">
          <div style="font-size: 54px; line-height: 1;">🍺</div>
          <h1 style="margin: 10px 0 4px; font-size: 1.75rem;">HopfenRunde</h1>
          <p class="muted small" style="margin: 0;">Richte dein Biertasting in 30 Sekunden ein.</p>
        </div>

        <form id="setup-form" class="card form-stack">
          <div class="section-label">1. Event-Details</div>
          <div class="field">
            <label for="setup-title">Titel des Tastings *</label>
            <input id="setup-title" type="text" required value="Großes Biertasting" placeholder="z. B. Sommer-Biertasting 2026" />
          </div>
          <div class="field">
            <label for="setup-desc">Kurze Info / Treffpunkt (optional)</label>
            <textarea id="setup-desc" placeholder="z. B. Jeder bringt 3 Biere mit – Samstag ab 19 Uhr!"></textarea>
          </div>

          <div class="divider"></div>
          <div class="section-label">2. Dein Admin-Zugang</div>
          <div class="form-row">
            <div class="field">
              <label for="setup-admin-name">Dein Name *</label>
              <input id="setup-admin-name" type="text" required placeholder="z. B. Ben" />
            </div>
            <div class="field">
              <label for="setup-admin-pin">Deine Admin-PIN (min. 4 Zeichen) *</label>
              <input id="setup-admin-pin" type="password" inputmode="numeric" required minlength="4" placeholder="z. B. 1234" />
            </div>
          </div>

          <label class="checkbox-row">
            <input id="setup-self-rate" type="checkbox" />
            <span class="small">Teilnehmer dürfen auch ihr <strong>eigenes</strong> Bier bewerten</span>
          </label>

          <button type="submit" class="btn btn-primary btn-full">🍻 Tasting erstellen & starten</button>
        </form>
      </main>
    `;
  }

  // ---------------------------------------------------------------------------
  // Render: Auth Screen (Guest Join / Login)
  // ---------------------------------------------------------------------------

  function renderAuthScreen() {
    const ev = store.state.event;
    const prefillCode = getQueryJoinCode();
    const isReg = store.authMode === "register";

    return `
      <main class="main-content" style="justify-content:center; padding-top: 24px;">
        <div style="text-align:center;">
          <div style="font-size: 50px; line-height: 1;">🍻</div>
          <h1 style="margin: 10px 0 4px; font-size: 1.65rem;">${esc(ev.title)}</h1>
          ${ev.description ? `<p class="muted small" style="margin: 4px 0 0;">${esc(ev.description)}</p>` : ""}
        </div>

        <div class="card">
          <div class="segmented">
            <button type="button" class="${isReg ? "active" : ""}" data-auth-mode="register">Neu anmelden</button>
            <button type="button" class="${!isReg ? "active" : ""}" data-auth-mode="login">Einloggen</button>
          </div>

          ${isReg ? `
            <form id="register-form" class="form-stack">
              <div class="field">
                <label for="reg-code">Einladungs-Code *</label>
                <input id="reg-code" type="text" required value="${esc(prefillCode)}" placeholder="z. B. 7K4P9Q" style="text-transform:uppercase; letter-spacing:0.12em;" />
              </div>
              <div class="field">
                <label for="reg-name">Dein Name *</label>
                <input id="reg-name" type="text" required placeholder="z. B. Lisa" autocomplete="name" />
              </div>
              <div class="field">
                <label for="reg-pin">Persönliche PIN (min. 4 Zeichen) *</label>
                <input id="reg-pin" type="password" inputmode="numeric" required minlength="4" placeholder="Merke dir diese PIN für den Abend" />
              </div>
              <p class="tiny muted" style="margin:0;">Mit Name & PIN kannst du dich später am Tasting-Abend jederzeit wieder anmelden.</p>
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

        <div class="card" style="padding: 14px 16px;">
          <div class="pills" style="justify-content:center;">
            <span class="pill">👥 ${store.state.participants.length} Teilnehmer</span>
            <span class="pill">🍺 ${store.state.beers.length} Biere angemeldet</span>
          </div>
        </div>
      </main>
    `;
  }

  // ---------------------------------------------------------------------------
  // Render: Header & Bottom Navigation
  // ---------------------------------------------------------------------------

  function renderHeader() {
    const { event, me, draw_summary } = store.state;
    let statusText = "Anmeldung offen";
    let dotClass = "";
    if (event.status === "live") {
      statusText = draw_summary.current_round > 0
        ? `Live · Runde ${draw_summary.current_round}`
        : "Live · Bereit zum Auslosen";
      dotClass = "live";
    } else if (event.status === "finished") {
      statusText = "Siegerehrung 🏆";
      dotClass = "finished";
    }

    return `
      <header class="topbar">
        <div class="brand">
          <div class="brand-icon">🍺</div>
          <div class="brand-text">
            <div class="brand-title">${esc(event.title)}</div>
            <div class="brand-sub"><span class="status-dot ${dotClass}"></span>${esc(statusText)}</div>
          </div>
        </div>
        <div class="user-pill">
          <span>${esc(me.name)}</span>
          ${me.is_admin ? `<span class="admin-badge">Admin</span>` : ""}
          <button type="button" id="logout-btn" class="btn-ghost" title="Ausloggen" style="padding:2px 6px; min-height:24px;">↪</button>
        </div>
      </header>
    `;
  }

  function renderBottomNav() {
    const { event, me } = store.state;
    const tabs = [];

    if (event.status === "registration") {
      tabs.push({ id: "main", icon: "🍺", label: "Meine Biere" });
      tabs.push({ id: "secondary", icon: "📋", label: "Alle Biere" });
    } else if (event.status === "live") {
      tabs.push({ id: "main", icon: "⭐", label: "Bewerten" });
      tabs.push({ id: "secondary", icon: "📜", label: "Verlauf" });
    } else {
      tabs.push({ id: "main", icon: "🏆", label: "Siegerehrung" });
      tabs.push({ id: "secondary", icon: "📜", label: "Alle Biere" });
    }

    if (me.is_admin) {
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
  // Render: Registration Phase
  // ---------------------------------------------------------------------------

  function renderBeerForm(beer = null, showOwnerSelect = false) {
    const isEdit = Boolean(beer);
    const participants = store.state.participants;
    return `
      <form id="${isEdit ? "edit-beer-form" : "add-beer-form"}" data-beer-id="${beer ? beer.id : ""}" class="form-stack">
        ${showOwnerSelect ? `
          <div class="field">
            <label for="beer-owner">Mitgebracht von</label>
            <select id="beer-owner">
              ${participants.map((p) => `
                <option value="${p.id}" ${(beer ? beer.owner_id : store.state.me.id) === p.id ? "selected" : ""}>${esc(p.name)}</option>
              `).join("")}
            </select>
          </div>
        ` : ""}
        <div class="field">
          <label for="beer-name">Biername *</label>
          <input id="beer-name" type="text" required value="${esc(beer?.name || "")}" placeholder="z. B. Augustiner Edelstoff" />
        </div>
        <div class="form-row">
          <div class="field">
            <label for="beer-brewery">Brauerei</label>
            <input id="beer-brewery" type="text" value="${esc(beer?.brewery || "")}" placeholder="z. B. Augustiner-Bräu" />
          </div>
          <div class="field">
            <label for="beer-style">Bierstil</label>
            <input id="beer-style" type="text" value="${esc(beer?.style || "")}" placeholder="z. B. Helles, IPA, Pils" />
          </div>
        </div>
        <div class="form-row">
          <div class="field">
            <label for="beer-abv">Alkoholgehalt (%)</label>
            <input id="beer-abv" type="text" value="${esc(beer?.abv || "")}" placeholder="z. B. 5,6 %" />
          </div>
          <div class="field">
            <label for="beer-notes">Kurzinfo / Fun Fact</label>
            <input id="beer-notes" type="text" value="${esc(beer?.notes || "")}" placeholder="z. B. Aus dem Urlaub mitgebracht" />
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

  function renderRegistrationMain() {
    const { me, beers, event, draw_summary } = store.state;
    const myBeers = beers.filter((b) => b.owner_id === me.id);
    const editingBeer = store.editingBeerId
      ? beers.find((b) => b.id === store.editingBeerId)
      : null;

    return `
      <div class="card card-highlight">
        <div class="section-label">Willkommen, ${esc(me.name)}!</div>
        <h2 class="card-title" style="margin-bottom:6px;">Melde deine Biere an</h2>
        <p class="small muted" style="margin:0;">
          Trage alle Biere ein, die du zum Tasting mitbringst. Sobald alle bereit sind, startet der Admin das Tasting und lost die Biere rundenweise zufällig aus.
        </p>
        ${event.description ? `<div class="notice" style="margin-top:12px;">📅 ${esc(event.description)}</div>` : ""}
        <div class="pills" style="margin-top:12px;">
          <span class="pill pill-amber">🍺 Deine Biere: ${myBeers.length}</span>
          <span class="pill">Gesamt: ${draw_summary.total_beers} Biere</span>
          <span class="pill">👥 ${store.state.participants.length} Teilnehmer</span>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">${editingBeer ? "Bier bearbeiten" : "Neues Bier eintragen"}</h3>
        </div>
        ${renderBeerForm(editingBeer, false)}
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
                <div class="item-main">
                  <div class="item-title">${esc(b.name)}</div>
                  <div class="item-meta">
                    ${[b.brewery, b.style, b.abv].filter(Boolean).map(esc).join(" · ") || "Keine weiteren Details"}
                  </div>
                  ${b.notes ? `<div class="tiny muted" style="margin-top:4px;">„${esc(b.notes)}“</div>` : ""}
                </div>
                <div class="item-actions">
                  <button type="button" class="btn btn-secondary btn-sm" data-edit-beer="${b.id}">✏️</button>
                  <button type="button" class="btn btn-danger btn-sm" data-delete-beer="${b.id}">🗑️</button>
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
    return `
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Teilnehmer (${participants.length})</h3>
        </div>
        <div class="pills">
          ${participants.map((p) => `
            <span class="pill ${p.id === me.id ? "pill-amber" : ""}">
              ${p.is_admin ? "👑 " : ""}${esc(p.name)} · ${p.beer_count} 🍺
            </span>
          `).join("")}
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Alle angemeldeten Biere (${beers.length})</h3>
        </div>
        ${beers.length === 0 ? `
          <div class="empty-state">
            <div class="emoji">🍺</div>
            <div>Noch keine Biere eingetragen.</div>
          </div>
        ` : `
          <div class="list">
            ${beers.map((b) => `
              <div class="list-item">
                <div class="item-main">
                  <div class="item-title">${esc(b.name)}</div>
                  <div class="item-meta">
                    Mitgebracht von <strong>${esc(b.owner_name)}</strong>
                    ${[b.brewery, b.style, b.abv].filter(Boolean).length ? " · " + [b.brewery, b.style, b.abv].filter(Boolean).map(esc).join(" · ") : ""}
                  </div>
                  ${b.notes ? `<div class="tiny muted" style="margin-top:4px;">„${esc(b.notes)}“</div>` : ""}
                  ${b.draw_order ? `<div style="margin-top:6px;"><span class="pill pill-green">Runde ${b.round_number} · Bier #${b.draw_order}</span></div>` : ""}
                </div>
                ${(me.is_admin && event.status !== "finished") ? `
                  <div class="item-actions">
                    <button type="button" class="btn btn-danger btn-sm" data-delete-beer="${b.id}">🗑️</button>
                  </div>
                ` : ""}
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
    const { draw_summary, active_beer } = store.state;
    const remaining = draw_summary.remaining_count;
    return `
      <div class="card" style="border-color: rgba(245, 158, 11, 0.4); padding: 14px 16px;">
        <div class="section-label">Admin-Steuerung</div>
        <div class="btn-row">
          ${remaining > 0 ? `
            <button type="button" id="quick-draw-btn" class="btn btn-primary" style="flex:1;">
              🎲 ${active_beer ? "Nächstes Bier auslosen" : "Erstes Bier auslosen"} (${remaining} übrig)
            </button>
          ` : `
            <button type="button" id="quick-finish-btn" class="btn btn-primary" style="flex:1;">
              🏆 Alle Biere durch – Siegerehrung starten!
            </button>
          `}
        </div>
        ${active_beer ? `
          <div class="tiny muted" style="margin-top:8px;">
            Aktuell: ${active_beer.voter_count} von ${active_beer.eligible_voter_count} Bewertungen eingegangen.
            ${draw_summary.remaining_in_current_round > 0
              ? `Noch ${draw_summary.remaining_in_current_round} in Runde ${draw_summary.current_round}.`
              : remaining > 0 ? `Runde ${draw_summary.current_round} komplett – nächster Zug startet Runde ${draw_summary.current_round + 1}!` : "Alle Runden abgeschlossen."}
          </div>
        ` : ""}
      </div>
    `;
  }

  function renderLiveMain() {
    const { event, me, active_beer, beers, criteria, draw_summary } = store.state;

    const targetBeer = store.selectedBeerIdForVote
      ? beers.find((b) => b.id === store.selectedBeerIdForVote && b.draw_order !== null) || active_beer
      : active_beer;

    const quickBar = me.is_admin ? renderAdminQuickBar() : "";

    if (!targetBeer) {
      return `
        ${quickBar}
        <div class="card empty-state" style="padding: 40px 20px;">
          <div class="emoji">🎲</div>
          <h2 class="card-title" style="margin-bottom:8px;">Gleich geht's los!</h2>
          <p class="muted small" style="margin:0;">
            ${me.is_admin
              ? "Klicke oben auf „Erstes Bier auslosen“, um Runde 1 zu starten!"
              : "Der Admin lost jeden Moment das erste Bier aus. Deine Ansicht aktualisiert sich automatisch."}
          </p>
        </div>
      `;
    }

    const isViewingOlder = active_beer && targetBeer.id !== active_beer.id;
    const isOwnBeer = targetBeer.owner_id === me.id;
    const canVote = event.allow_self_rating || !isOwnBeer;
    const draft = getDraftForBeer(targetBeer.id);
    const alreadySaved = Boolean(store.state.my_votes?.[targetBeer.id]?.ratings && Object.keys(store.state.my_votes[targetBeer.id].ratings).length === criteria.length);
    const allRated = criteria.every((c) => Number(draft.ratings[c.id]) >= 1 && Number(draft.ratings[c.id]) <= 5);

    // Personal weighted average preview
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

    const progressPct = targetBeer.eligible_voter_count > 0
      ? Math.min(100, Math.round((targetBeer.voter_count / targetBeer.eligible_voter_count) * 100))
      : 100;

    return `
      ${quickBar}

      ${isViewingOlder ? `
        <div class="notice notice-amber" style="display:flex; align-items:center; justify-content:space-between; gap:10px;">
          <span>Du bearbeitest gerade ein früheres Bier (#${targetBeer.draw_order}).</span>
          <button type="button" id="back-to-active-btn" class="btn btn-secondary btn-sm">Zum aktuellen Bier</button>
        </div>
      ` : ""}

      <div class="card card-highlight hero-beer">
        <div class="pills">
          <span class="pill pill-amber">Runde ${targetBeer.round_number}</span>
          <span class="pill">Bier #${targetBeer.draw_order} von ${draw_summary.total_beers}</span>
          ${alreadySaved ? `<span class="pill pill-green">✓ Bewertet</span>` : ""}
        </div>

        <h1 class="hero-beer-name">${esc(targetBeer.name)}</h1>

        <div class="item-meta" style="font-size:0.92rem;">
          ${[targetBeer.brewery, targetBeer.style, targetBeer.abv].filter(Boolean).map(esc).join(" · ") || ""}
        </div>

        <div class="owner-banner">
          <span>🍻</span>
          <span>Mitgebracht von <strong>${esc(targetBeer.owner_name)}</strong></span>
        </div>

        ${targetBeer.notes ? `<div class="quote-item" style="margin-top:10px;">„${esc(targetBeer.notes)}“</div>` : ""}

        <div class="progress-wrap">
          <div class="progress-header">
            <span>Abgegebene Bewertungen</span>
            <strong>${targetBeer.voter_count} / ${targetBeer.eligible_voter_count}</strong>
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
        <form id="vote-form" data-beer-id="${targetBeer.id}" class="card form-stack">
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
                        data-rate-beer="${targetBeer.id}"
                        data-rate-crit="${c.id}"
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
            <textarea id="vote-comment" data-comment-beer="${targetBeer.id}" placeholder="z. B. Schön hopfig, angenehme Bittere, erfrischend…">${esc(draft.comment || "")}</textarea>
          </div>

          <button type="submit" class="btn btn-primary btn-full" ${allRated ? "" : "disabled"}>
            ${alreadySaved ? "💾 Bewertung aktualisieren" : "✅ Bewertung abgeben"}
          </button>
        </form>
      `}
    `;
  }

  function renderLiveHistory() {
    const { beers, active_beer, me, event, draw_summary } = store.state;
    const drawn = beers.filter((b) => b.draw_order !== null).sort((a, b) => b.draw_order - a.draw_order);
    const undrawnCount = draw_summary.remaining_count;

    return `
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Bisher ausgelost (${drawn.length} / ${draw_summary.total_beers})</h3>
          <span class="pill">${undrawnCount} noch im Topf</span>
        </div>

        ${drawn.length === 0 ? `
          <div class="empty-state">
            <div class="emoji">⏳</div>
            <div>Es wurde noch kein Bier ausgelost.</div>
          </div>
        ` : `
          <div class="list">
            ${drawn.map((b) => {
              const isCurrent = active_beer && active_beer.id === b.id;
              const isOwn = b.owner_id === me.id;
              const canVote = event.allow_self_rating || !isOwn;
              return `
                <div class="list-item ${isCurrent ? "active-item" : ""}">
                  <div class="item-main">
                    <div class="pills" style="margin-bottom:5px;">
                      <span class="pill pill-amber">Runde ${b.round_number} · #${b.draw_order}</span>
                      ${isCurrent ? `<span class="pill pill-green">Aktuell</span>` : ""}
                      ${b.user_voted ? `<span class="pill pill-green">✓ Bewertet</span>` : (canVote ? `<span class="pill">Offen</span>` : `<span class="pill">Dein Bier</span>`)}
                    </div>
                    <div class="item-title">${esc(b.name)}</div>
                    <div class="item-meta">von <strong>${esc(b.owner_name)}</strong>${b.brewery ? " · " + esc(b.brewery) : ""} · ${b.voter_count}/${b.eligible_voter_count} Stimmen</div>
                  </div>
                  ${canVote ? `
                    <div class="item-actions">
                      <button type="button" class="btn btn-secondary btn-sm" data-open-vote="${b.id}">
                        ${b.user_voted ? "Ändern" : "Bewerten"}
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
  // Render: Finished / Siegerehrung (Top-3 Podium!)
  // ---------------------------------------------------------------------------

  function renderPodiumSlot(place, medal, beer) {
    const label = place === 1 ? "1. Platz" : place === 2 ? "2. Platz" : "3. Platz";
    return `
      <div class="podium-slot">
        <div class="podium-card ${beer ? `place-${place} revealed` : "mystery"}">
          <div class="podium-medal">${medal}</div>
          ${beer ? `
            <div class="podium-beer">${esc(beer.name)}</div>
            <div class="podium-owner">von ${esc(beer.owner_name)}</div>
            <div class="podium-score">${beer.average_score.toFixed(2)} ★</div>
            <div class="tiny muted">${beer.voter_count} ${beer.voter_count === 1 ? "Stimme" : "Stimmen"}</div>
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

    const stage = results.reveal_stage;
    const vp = results.visible_podium;

    const adminRevealCard = me.is_admin ? `
      <div class="card" style="border-color: rgba(251, 191, 36, 0.5);">
        <div class="section-label">Admin · Siegerehrung steuern</div>
        <p class="small muted" style="margin: 0 0 10px;">
          Enthülle die Top 3 Schritt für Schritt – alle Handys aktualisieren sich live!
        </p>
        <div class="btn-row">
          ${stage < 1 && vp.podium_count >= 3 ? `<button type="button" class="btn btn-primary" data-reveal-stage="1" style="flex:1;">🥉 Platz 3 enthüllen</button>` : ""}
          ${stage < 2 && vp.podium_count >= 2 && (stage >= 1 || vp.podium_count < 3) ? `<button type="button" class="btn btn-primary" data-reveal-stage="2" style="flex:1;">🥈 Platz 2 enthüllen</button>` : ""}
          ${stage < 3 && vp.podium_count >= 1 && (stage >= 2 || vp.podium_count < 2) ? `<button type="button" class="btn btn-primary" data-reveal-stage="3" style="flex:1;">🥇 Platz 1 enthüllen!</button>` : ""}
          ${stage === 3 ? `<button type="button" class="btn btn-primary" data-reveal-stage="4" style="flex:1;">📊 Komplette Rangliste & Details zeigen</button>` : ""}
          ${stage < 4 ? `<button type="button" class="btn btn-secondary btn-sm" data-reveal-stage="4">Alles sofort zeigen</button>` : ""}
          ${stage > 0 ? `<button type="button" class="btn btn-ghost btn-sm" data-reveal-stage="0">Zurücksetzen</button>` : ""}
        </div>
      </div>
    ` : "";

    if (results.total_rated_beers === 0) {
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

        ${stage === 0 && !me.is_admin ? `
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
                      <div class="item-title">${esc(s.user_name)}</div>
                      <div class="tiny muted">${s.rated_beers} bewertete ${s.rated_beers === 1 ? "Bier" : "Biere"}</div>
                    </div>
                  </div>
                  <div class="score-pill">${s.average_score.toFixed(2)} ★</div>
                </div>
              `).join("")}
            </div>
          </div>
        ` : ""}

        ${results.category_winners.length > 0 ? `
          <div class="card">
            <div class="section-label">✨ Kategoriesieger</div>
            <div class="list">
              ${results.category_winners.map((cw) => `
                <div class="list-item">
                  <div class="item-main">
                    <div class="tiny" style="color:var(--amber-bright); font-weight:700;">${esc(cw.criterion_name)}</div>
                    <div class="item-title">${esc(cw.beer_name)}</div>
                    <div class="tiny muted">von ${esc(cw.owner_name)}</div>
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
            <span class="pill">${results.leaderboard.length} Biere</span>
          </div>
          <div class="list">
            ${results.leaderboard.map((b) => `
              <div class="list-item" style="flex-direction:column; gap:8px;">
                <div style="display:flex; justify-content:space-between; align-items:flex-start; width:100%; gap:10px;">
                  <div style="display:flex; gap:10px; align-items:flex-start; min-width:0;">
                    <span class="rank-badge ${b.rank && b.rank <= 3 ? `rank-${b.rank}` : ""}">${b.rank ?? "–"}</span>
                    <div class="item-main">
                      <div class="item-title">${esc(b.name)}</div>
                      <div class="item-meta">
                        von <strong>${esc(b.owner_name)}</strong>
                        ${[b.brewery, b.style, b.abv].filter(Boolean).length ? " · " + [b.brewery, b.style, b.abv].filter(Boolean).map(esc).join(" · ") : ""}
                      </div>
                    </div>
                  </div>
                  <div style="text-align:right;">
                    <div class="score-pill">${b.has_votes ? `${b.average_score.toFixed(2)} ★` : "–"}</div>
                    <div class="tiny muted">${b.voter_count} ${b.voter_count === 1 ? "Stimme" : "Stimmen"}</div>
                  </div>
                </div>

                ${b.has_votes ? `
                  <div class="breakdown-grid" style="width:100%;">
                    ${b.criteria_scores.map((cs) => `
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
                      <div class="quote-item"><strong>${esc(cm.user_name)}:</strong> „${esc(cm.comment)}“</div>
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
  // Render: Admin Dashboard
  // ---------------------------------------------------------------------------

  function renderAdminTab() {
    const { event, participants, criteria, beers, draw_summary, active_beer } = store.state;
    const inviteUrl = getInviteUrl();
    const editingCrit = store.editingCriterionId
      ? criteria.find((c) => c.id === store.editingCriterionId)
      : null;

    return `
      <!-- 1. Live / Phase Controls -->
      <div class="card card-highlight">
        <div class="section-label">Tasting-Steuerung</div>
        <div class="pills" style="margin-bottom:12px;">
          <span class="pill pill-amber">Status: ${event.status === "registration" ? "Anmeldung" : event.status === "live" ? "Live" : "Beendet"}</span>
          <span class="pill">🍺 ${draw_summary.drawn_count} / ${draw_summary.total_beers} ausgelost</span>
          <span class="pill">Runde ${draw_summary.current_round}</span>
        </div>

        ${draw_summary.unequal_beer_counts && event.status === "registration" ? `
          <div class="notice notice-amber" style="margin-bottom:12px;">
            ℹ️ Hinweis: Einige Teilnehmer haben unterschiedlich viele Biere eingetragen. Die Auslosung bleibt trotzdem rundenweise fair – sobald alle Biere einer Person verkostet sind, machen die übrigen weiter.
          </div>
        ` : ""}

        <div class="btn-row">
          ${event.status === "registration" ? `
            <button type="button" id="admin-start-btn" class="btn btn-primary btn-full" ${beers.length < 1 ? "disabled" : ""}>
              🚀 Anmeldung schließen & Tasting starten
            </button>
          ` : ""}

          ${event.status === "live" ? `
            ${draw_summary.remaining_count > 0 ? `
              <button type="button" id="admin-draw-btn" class="btn btn-primary btn-full">
                🎲 Nächstes Bier auslosen (${draw_summary.remaining_count} übrig)
              </button>
            ` : ""}
            <button type="button" id="admin-finish-btn" class="btn btn-success" style="flex:1;">
              🏆 Siegerehrung starten
            </button>
            <button type="button" id="admin-reopen-reg-btn" class="btn btn-secondary">
              ↩ Anmeldung wieder öffnen
            </button>
          ` : ""}

          ${event.status === "finished" ? `
            <button type="button" id="admin-back-live-btn" class="btn btn-secondary" style="flex:1;">
              ↩ Zurück zum Live-Tasting
            </button>
            <a class="btn btn-secondary" href="/api/admin/export?format=csv" target="_blank">📥 CSV-Export</a>
            <a class="btn btn-secondary" href="/api/admin/export?format=json" target="_blank">📥 JSON</a>
          ` : ""}
        </div>

        ${event.status === "live" && active_beer ? `
          <div class="divider"></div>
          <div class="small" style="font-weight:700; margin-bottom:6px;">
            Stimmen für „${esc(active_beer.name)}“ (${active_beer.voter_count}/${active_beer.eligible_voter_count}):
          </div>
          <div class="pills">
            ${participants.filter((p) => p.can_vote_active_beer).map((p) => `
              <span class="pill ${p.voted_active_beer ? "pill-green" : ""}">
                ${p.voted_active_beer ? "✓" : "⏳"} ${esc(p.name)}
              </span>
            `).join("")}
          </div>
        ` : ""}
      </div>

      <!-- 2. Invite Link & QR Code -->
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Einladungslink & QR-Code</h3>
          <button type="button" id="regen-code-btn" class="btn btn-ghost btn-sm">Neuer Code</button>
        </div>
        <div class="invite-box">
          <div class="qr-frame">
            <img src="/api/qr?v=${encodeURIComponent(event.invite_code)}" alt="QR-Code zum Beitreten" />
          </div>
          <div class="code-badge">${esc(event.invite_code)}</div>
          <input type="text" readonly value="${esc(inviteUrl)}" id="invite-url-input" style="text-align:center; font-size:0.84rem;" />
          <button type="button" id="copy-invite-btn" class="btn btn-primary btn-full">📋 Einladungslink kopieren</button>
        </div>
      </div>

      <!-- 3. Configurable Rating Criteria -->
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Bewertungsfaktoren (1–5 ★)</h3>
          <span class="pill">${criteria.length} Faktoren</span>
        </div>
        <p class="small muted" style="margin: 0 0 12px;">
          Du kannst die Faktoren jederzeit anpassen, umbenennen, gewichten oder neue hinzufügen.
        </p>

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
                ${idx > 0 ? `<button type="button" class="btn btn-ghost btn-sm" data-move-crit="${c.id}" data-dir="-1" title="Nach oben">↑</button>` : ""}
                ${idx < criteria.length - 1 ? `<button type="button" class="btn btn-ghost btn-sm" data-move-crit="${c.id}" data-dir="1" title="Nach unten">↓</button>` : ""}
                <button type="button" class="btn btn-secondary btn-sm" data-edit-crit="${c.id}">✏️</button>
                <button type="button" class="btn btn-danger btn-sm" data-delete-crit="${c.id}" ${criteria.length <= 1 ? "disabled" : ""}>🗑️</button>
              </div>
            </div>
          `).join("")}
        </div>

        <form id="criterion-form" data-crit-id="${editingCrit ? editingCrit.id : ""}" class="form-stack">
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

      <!-- 4. Admin Add Beer for Anyone (helpful for latecomers) -->
      ${event.status !== "finished" ? `
        <div class="card">
          <div class="card-header">
            <h3 class="card-title">Bier für Teilnehmer nachtragen</h3>
          </div>
          ${renderBeerForm(null, true)}
        </div>
      ` : ""}

      <!-- 5. Participants Management -->
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Teilnehmer verwalten (${participants.length})</h3>
        </div>
        <div class="list">
          ${participants.map((p) => `
            <div class="list-item">
              <div class="item-main">
                <div class="item-title">${p.is_admin ? "👑 " : ""}${esc(p.name)}</div>
                <div class="tiny muted">${p.beer_count} Biere (${p.undrawn_count} noch offen)</div>
              </div>
              <div class="item-actions">
                <button type="button" class="btn btn-secondary btn-sm" data-reset-pin="${p.id}" data-user-name="${esc(p.name)}">🔑 PIN</button>
                ${!p.is_admin ? `<button type="button" class="btn btn-danger btn-sm" data-delete-user="${p.id}" data-user-name="${esc(p.name)}">🗑️</button>` : ""}
              </div>
            </div>
          `).join("")}
        </div>
      </div>

      <!-- 6. Event Settings & Safe Dry-Run Reset -->
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Tasting-Einstellungen</h3>
        </div>
        <form id="event-settings-form" class="form-stack">
          <div class="field">
            <label for="ev-title">Titel</label>
            <input id="ev-title" type="text" required value="${esc(event.title)}" />
          </div>
          <div class="field">
            <label for="ev-desc">Beschreibung / Info</label>
            <textarea id="ev-desc">${esc(event.description)}</textarea>
          </div>
          <label class="checkbox-row">
            <input id="ev-self-rate" type="checkbox" ${event.allow_self_rating ? "checked" : ""} />
            <span class="small">Teilnehmer dürfen ihr eigenes Bier mitbewerten</span>
          </label>
          <button type="submit" class="btn btn-secondary btn-full">💾 Einstellungen speichern</button>
        </form>

        <div class="divider"></div>
        <button type="button" id="admin-reset-btn" class="btn btn-danger btn-full">
          🔄 Testlauf zurücksetzen (Auslosung & Stimmen löschen)
        </button>
        <p class="tiny muted" style="margin:6px 0 0;">
          Behält alle Teilnehmer, Biere und Bewertungsfaktoren – löscht nur Auslosungsreihenfolge & abgegebene Sterne.
        </p>
      </div>
    `;
  }

  // ---------------------------------------------------------------------------
  // Master Render
  // ---------------------------------------------------------------------------

  function render() {
    const root = document.getElementById("app");
    if (!root || !store.state) return;

    if (!store.state.initialized) {
      root.className = "app-shell no-nav";
      root.innerHTML = renderSetupScreen();
      bindEvents();
      return;
    }

    if (!store.state.me) {
      root.className = "app-shell no-nav";
      root.innerHTML = renderAuthScreen();
      bindEvents();
      return;
    }

    // Ensure non-admins never stay on admin tab
    if (store.activeTab === "admin" && !store.state.me.is_admin) {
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

    bindEvents();
  }

  // ---------------------------------------------------------------------------
  // Event Binding
  // ---------------------------------------------------------------------------

  function bindEvents() {
    // Setup form
    const setupForm = document.getElementById("setup-form");
    if (setupForm) {
      setupForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const res = await api("/api/setup", {
            method: "POST",
            body: {
              title: document.getElementById("setup-title").value,
              description: document.getElementById("setup-desc").value,
              admin_name: document.getElementById("setup-admin-name").value,
              admin_pin: document.getElementById("setup-admin-pin").value,
              allow_self_rating: document.getElementById("setup-self-rate").checked,
            },
          });
          localStorage.setItem(TOKEN_KEY, res.session_token);
          store.activeTab = "admin";
          toast("Biertasting eingerichtet! Teile jetzt den Einladungslink.", "success");
          await refreshState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    }

    // Auth toggle
    document.querySelectorAll("[data-auth-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        store.authMode = btn.dataset.authMode;
        render();
      });
    });

    // Register form
    const regForm = document.getElementById("register-form");
    if (regForm) {
      regForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const res = await api("/api/auth/register", {
            method: "POST",
            body: {
              invite_code: document.getElementById("reg-code").value,
              name: document.getElementById("reg-name").value,
              pin: document.getElementById("reg-pin").value,
            },
          });
          localStorage.setItem(TOKEN_KEY, res.session_token);
          toast(`Willkommen, ${res.user.name}!`, "success");
          await refreshState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    }

    // Login form
    const loginForm = document.getElementById("login-form");
    if (loginForm) {
      loginForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const res = await api("/api/auth/login", {
            method: "POST",
            body: {
              name: document.getElementById("login-name").value,
              pin: document.getElementById("login-pin").value,
            },
          });
          localStorage.setItem(TOKEN_KEY, res.session_token);
          toast(`Schön, dass du wieder da bist, ${res.user.name}!`, "success");
          await refreshState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    }

    // Logout
    const logoutBtn = document.getElementById("logout-btn");
    if (logoutBtn) {
      logoutBtn.addEventListener("click", async () => {
        await api("/api/auth/logout", { method: "POST" }).catch(() => {});
        localStorage.removeItem(TOKEN_KEY);
        store.draftVotes = {};
        store.dirtyBeerIds.clear();
        store.activeTab = "main";
        await refreshState();
      });
    }

    // Bottom navigation
    document.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        store.activeTab = btn.dataset.tab;
        render();
        window.scrollTo({ top: 0, behavior: "instant" });
      });
    });

    // Add / Edit Beer forms
    const addBeerForm = document.getElementById("add-beer-form");
    if (addBeerForm) {
      addBeerForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const ownerSelect = addBeerForm.querySelector("#beer-owner");
        try {
          await api("/api/beers", {
            method: "POST",
            body: {
              name: addBeerForm.querySelector("#beer-name").value,
              brewery: addBeerForm.querySelector("#beer-brewery").value,
              style: addBeerForm.querySelector("#beer-style").value,
              abv: addBeerForm.querySelector("#beer-abv").value,
              notes: addBeerForm.querySelector("#beer-notes").value,
              owner_id: ownerSelect ? Number(ownerSelect.value) : null,
            },
          });
          toast("Bier angemeldet! 🍺", "success");
          await refreshState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    }

    const editBeerForm = document.getElementById("edit-beer-form");
    if (editBeerForm) {
      editBeerForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const beerId = Number(editBeerForm.dataset.beerId);
        try {
          await api(`/api/beers/${beerId}`, {
            method: "PUT",
            body: {
              name: editBeerForm.querySelector("#beer-name").value,
              brewery: editBeerForm.querySelector("#beer-brewery").value,
              style: editBeerForm.querySelector("#beer-style").value,
              abv: editBeerForm.querySelector("#beer-abv").value,
              notes: editBeerForm.querySelector("#beer-notes").value,
            },
          });
          store.editingBeerId = null;
          toast("Bier aktualisiert!", "success");
          await refreshState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    }

    const cancelEditBeer = document.getElementById("cancel-edit-beer");
    if (cancelEditBeer) {
      cancelEditBeer.addEventListener("click", () => {
        store.editingBeerId = null;
        render();
      });
    }

    document.querySelectorAll("[data-edit-beer]").forEach((btn) => {
      btn.addEventListener("click", () => {
        store.editingBeerId = Number(btn.dataset.editBeer);
        render();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    });

    document.querySelectorAll("[data-delete-beer]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!confirm("Dieses Bier wirklich löschen?")) return;
        try {
          await api(`/api/beers/${Number(btn.dataset.deleteBeer)}`, { method: "DELETE" });
          toast("Bier entfernt.", "info");
          await refreshState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });

    // Live star rating interactions
    document.querySelectorAll("[data-rate-beer]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const beerId = Number(btn.dataset.rateBeer);
        const critId = Number(btn.dataset.rateCrit);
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
        const beerId = Number(commentInput.dataset.commentBeer);
        const draft = getDraftForBeer(beerId);
        draft.comment = commentInput.value;
        store.dirtyBeerIds.add(beerId);
      });
    }

    const voteForm = document.getElementById("vote-form");
    if (voteForm) {
      voteForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const beerId = Number(voteForm.dataset.beerId);
        const draft = getDraftForBeer(beerId);
        try {
          await api(`/api/beers/${beerId}/vote`, {
            method: "POST",
            body: {
              ratings: draft.ratings,
              comment: draft.comment || "",
            },
          });
          store.dirtyBeerIds.delete(beerId);
          toast("Bewertung gespeichert! ⭐", "success");
          await refreshState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    }

    // Open previous beer to vote
    document.querySelectorAll("[data-open-vote]").forEach((btn) => {
      btn.addEventListener("click", () => {
        store.selectedBeerIdForVote = Number(btn.dataset.openVote);
        store.activeTab = "main";
        render();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    });

    const backActiveBtn = document.getElementById("back-to-active-btn");
    if (backActiveBtn) {
      backActiveBtn.addEventListener("click", () => {
        store.selectedBeerIdForVote = null;
        render();
      });
    }

    // Admin actions: Start / Draw / Finish / Reveal
    const handleDrawNext = async () => {
      try {
        const res = await api("/api/admin/draw-next", { method: "POST" });
        const b = res.drawn_beer;
        store.lastActiveBeerId = b.id;
        store.selectedBeerIdForVote = null;
        store.activeTab = "main";
        toast(`🎲 Runde ${b.round_number}: ${b.name} (von ${b.owner_name})!`, "success");
        await refreshState();
      } catch (err) {
        toast(err.message, "error");
      }
    };

    const handleFinish = async () => {
      if (!confirm("Tasting beenden und zur Siegerehrung wechseln?")) return;
      try {
        await api("/api/admin/finish", { method: "POST" });
        store.activeTab = "main";
        toast("Siegerehrung bereit! 🏆", "success");
        await refreshState();
      } catch (err) {
        toast(err.message, "error");
      }
    };

    document.getElementById("quick-draw-btn")?.addEventListener("click", handleDrawNext);
    document.getElementById("admin-draw-btn")?.addEventListener("click", handleDrawNext);
    document.getElementById("quick-finish-btn")?.addEventListener("click", handleFinish);
    document.getElementById("admin-finish-btn")?.addEventListener("click", handleFinish);

    document.getElementById("admin-start-btn")?.addEventListener("click", async () => {
      try {
        await api("/api/admin/start", { method: "POST" });
        store.activeTab = "main";
        toast("Tasting gestartet! Jetzt das erste Bier auslosen.", "success");
        await refreshState();
      } catch (err) {
        toast(err.message, "error");
      }
    });

    document.getElementById("admin-reopen-reg-btn")?.addEventListener("click", async () => {
      try {
        await api("/api/admin/reopen-registration", { method: "POST" });
        toast("Anmeldung wieder geöffnet.", "info");
        await refreshState();
      } catch (err) {
        toast(err.message, "error");
      }
    });

    document.getElementById("admin-back-live-btn")?.addEventListener("click", async () => {
      try {
        await api("/api/admin/start", { method: "POST" });
        store.activeTab = "main";
        toast("Zurück im Live-Tasting.", "info");
        await refreshState();
      } catch (err) {
        toast(err.message, "error");
      }
    });

    document.querySelectorAll("[data-reveal-stage]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const stage = Number(btn.dataset.revealStage);
        try {
          await api("/api/admin/reveal", { method: "POST", body: { stage } });
          await refreshState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });

    // Copy invite link & regenerate code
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

    document.getElementById("regen-code-btn")?.addEventListener("click", async () => {
      if (!confirm("Einen neuen Einladungs-Code erstellen? Der alte Link funktioniert dann nicht mehr für neue Gäste.")) return;
      try {
        await api("/api/admin/event", { method: "PUT", body: { regenerate_invite: true } });
        toast("Neuer Einladungs-Code erstellt.", "success");
        await refreshState();
      } catch (err) {
        toast(err.message, "error");
      }
    });

    // Criteria management
    const critForm = document.getElementById("criterion-form");
    if (critForm) {
      critForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const cid = critForm.dataset.critId;
        const body = {
          name: document.getElementById("crit-name").value,
          description: document.getElementById("crit-desc").value,
          weight: Number(document.getElementById("crit-weight").value),
        };
        try {
          if (cid) {
            await api(`/api/admin/criteria/${cid}`, { method: "PUT", body });
            store.editingCriterionId = null;
            toast("Faktor aktualisiert.", "success");
          } else {
            await api("/api/admin/criteria", { method: "POST", body });
            toast("Faktor hinzugefügt.", "success");
          }
          await refreshState();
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
        store.editingCriterionId = Number(btn.dataset.editCrit);
        render();
      });
    });

    document.querySelectorAll("[data-delete-crit]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!confirm("Diesen Bewertungsfaktor wirklich löschen?")) return;
        try {
          await api(`/api/admin/criteria/${Number(btn.dataset.deleteCrit)}`, { method: "DELETE" });
          toast("Faktor gelöscht.", "info");
          await refreshState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });

    document.querySelectorAll("[data-move-crit]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const cid = Number(btn.dataset.moveCrit);
        const dir = Number(btn.dataset.dir);
        const ids = store.state.criteria.map((c) => c.id);
        const idx = ids.indexOf(cid);
        const swapIdx = idx + dir;
        if (idx < 0 || swapIdx < 0 || swapIdx >= ids.length) return;
        [ids[idx], ids[swapIdx]] = [ids[swapIdx], ids[idx]];
        try {
          await api("/api/admin/criteria/reorder", { method: "POST", body: { ids } });
          await refreshState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });

    // Participants management
    document.querySelectorAll("[data-reset-pin]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const uid = Number(btn.dataset.resetPin);
        const name = btn.dataset.userName;
        const newPin = prompt(`Neue PIN für ${name} (mind. 4 Zeichen):`);
        if (!newPin) return;
        try {
          await api(`/api/admin/participants/${uid}/reset-pin`, {
            method: "POST",
            body: { new_pin: newPin },
          });
          toast(`PIN für ${name} wurde geändert.`, "success");
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });

    document.querySelectorAll("[data-delete-user]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const uid = Number(btn.dataset.deleteUser);
        const name = btn.dataset.userName;
        if (!confirm(`${name} und alle zugehörigen Biere & Bewertungen wirklich entfernen?`)) return;
        try {
          await api(`/api/admin/participants/${uid}`, { method: "DELETE" });
          toast(`${name} wurde entfernt.`, "info");
          await refreshState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });

    // Event Settings
    const settingsForm = document.getElementById("event-settings-form");
    if (settingsForm) {
      settingsForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          await api("/api/admin/event", {
            method: "PUT",
            body: {
              title: document.getElementById("ev-title").value,
              description: document.getElementById("ev-desc").value,
              allow_self_rating: document.getElementById("ev-self-rate").checked,
            },
          });
          toast("Einstellungen gespeichert!", "success");
          await refreshState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    }

    // Dry-run reset
    document.getElementById("admin-reset-btn")?.addEventListener("click", async () => {
      if (!confirm("Wirklich alle Auslosungen & Bewertungen zurücksetzen? Teilnehmer, Biere und Faktoren bleiben erhalten.")) return;
      try {
        await api("/api/admin/reset-tasting", { method: "POST" });
        store.draftVotes = {};
        store.dirtyBeerIds.clear();
        store.selectedBeerIdForVote = null;
        store.lastActiveBeerId = null;
        store.lastRevealStage = 0;
        toast("Testlauf zurückgesetzt! Alles bereit für den echten Start.", "success");
        await refreshState();
      } catch (err) {
        toast(err.message, "error");
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------

  async function init() {
    if (getQueryJoinCode()) {
      store.authMode = "register";
    }
    await refreshState({ silent: false });
    connectSSE();
  }

  init();
})();
