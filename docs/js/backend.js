/**
 * Multi-Tasting ("Mehrere Runden") Backend:
 * - FirestoreBackend: stores each independent tasting under `tastings/{tastingId}`
 *   with subcollections `users`, `criteria`, `beers`, `votes`.
 * - LocalDemoBackend: localStorage equivalent for previewing without Firebase.
 */

import { generateId, generateInviteCode, hashPin, verifyPin } from "./crypto.js";
import { pickNextBeer } from "./draw.js";

export const DEFAULT_CRITERIA = [
  { name: "Optik", description: "Farbe, Schaumkrone & Klarheit", weight: 1.0, sortOrder: 1 },
  { name: "Geruch", description: "Aroma, Hopfen- & Malznoten", weight: 1.0, sortOrder: 2 },
  { name: "Geschmack", description: "Antrunk, Vollmundigkeit & Balance", weight: 1.0, sortOrder: 3 },
  { name: "Abgang", description: "Nachgeschmack & Süffigkeit", weight: 1.0, sortOrder: 4 },
  { name: "Gesamteindruck", description: "Dein persönliches Gesamturteil", weight: 1.0, sortOrder: 5 },
];

const DEMO_STORAGE_KEY = "hopfenrunde_multi_demo_v2";

function nowIso() {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// Firebase Firestore Multi-Tasting Backend
// ---------------------------------------------------------------------------

export class FirestoreBackend {
  constructor(firebaseConfig) {
    this.mode = "firebase";
    this.config = firebaseConfig;
    this.db = null;
    this.fs = null;
    this.tastingsUnsub = null;
    this.roomUnsubs = [];

    this.tastingsList = []; // Array of { id, title, description, inviteCode, status, createdAt, adminName, ... }
    this.currentTastingId = null;
    this.snapshot = {
      tastingId: null,
      event: null,
      users: [],
      criteria: [],
      beers: [],
      votes: [],
    };
    this._readyFlags = { event: false, users: false, criteria: false, beers: false, votes: false };
    this._listeners = new Set();
    this._tastingsListeners = new Set();
    this._errorListeners = new Set();
  }

  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  onTastingsChange(fn) {
    this._tastingsListeners.add(fn);
    return () => this._tastingsListeners.delete(fn);
  }

  onError(fn) {
    this._errorListeners.add(fn);
    return () => this._errorListeners.delete(fn);
  }

  _emitRoom() {
    if (!this.currentTastingId) {
      for (const fn of this._listeners) fn(this.getRawSnapshot());
      return;
    }
    if (!Object.values(this._readyFlags).every(Boolean)) return;
    for (const fn of this._listeners) fn(this.getRawSnapshot());
  }

  _emitTastings() {
    const sorted = [...this.tastingsList].sort((a, b) =>
      String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
    );
    for (const fn of this._tastingsListeners) fn(sorted);
  }

  _emitError(err) {
    console.error("Firestore error:", err);
    for (const fn of this._errorListeners) fn(err);
  }

  getTastings() {
    return [...this.tastingsList].sort((a, b) =>
      String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
    );
  }

  getRawSnapshot() {
    return {
      tastingId: this.currentTastingId,
      event: this.snapshot.event,
      users: [...this.snapshot.users],
      criteria: [...this.snapshot.criteria],
      beers: [...this.snapshot.beers],
      votes: [...this.snapshot.votes],
    };
  }

  _roomDoc() {
    return this.fs.doc(this.db, "tastings", this.currentTastingId);
  }

  _subCol(name) {
    return this.fs.collection(this.db, "tastings", this.currentTastingId, name);
  }

  _subDoc(colName, docId) {
    return this.fs.doc(this.db, "tastings", this.currentTastingId, colName, docId);
  }

  async connect() {
    const [{ initializeApp, getApps }, fs] = await Promise.all([
      import("https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js"),
      import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js"),
    ]);

    const app = getApps().length ? getApps()[0] : initializeApp(this.config);
    this.db = fs.getFirestore(app);
    this.fs = fs;

    return new Promise((resolve, reject) => {
      let resolved = false;
      this.tastingsUnsub = fs.onSnapshot(
        fs.collection(this.db, "tastings"),
        (qSnap) => {
          this.tastingsList = qSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
          this._emitTastings();
          if (!resolved) {
            resolved = true;
            resolve();
          }
        },
        (err) => {
          this._emitError(err);
          if (!resolved) {
            resolved = true;
            reject(err);
          }
        }
      );
    });
  }

  closeTasting() {
    for (const u of this.roomUnsubs) u();
    this.roomUnsubs = [];
    this.currentTastingId = null;
    this.snapshot = {
      tastingId: null,
      event: null,
      users: [],
      criteria: [],
      beers: [],
      votes: [],
    };
    this._readyFlags = { event: false, users: false, criteria: false, beers: false, votes: false };
    this._emitRoom();
  }

  async openTasting(tastingId) {
    for (const u of this.roomUnsubs) u();
    this.roomUnsubs = [];
    this.currentTastingId = tastingId;
    this.snapshot = {
      tastingId,
      event: null,
      users: [],
      criteria: [],
      beers: [],
      votes: [],
    };
    this._readyFlags = { event: false, users: false, criteria: false, beers: false, votes: false };

    const fs = this.fs;
    return new Promise((resolve, reject) => {
      let resolved = false;
      const checkReady = () => {
        if (!resolved && Object.values(this._readyFlags).every(Boolean)) {
          resolved = true;
          resolve(this.getRawSnapshot());
        }
        this._emitRoom();
      };
      const handleErr = (err) => {
        this._emitError(err);
        if (!resolved) {
          resolved = true;
          reject(err);
        }
      };

      this.roomUnsubs.push(
        fs.onSnapshot(
          fs.doc(this.db, "tastings", tastingId),
          (snap) => {
            this.snapshot.event = snap.exists() ? { id: snap.id, ...snap.data() } : null;
            this._readyFlags.event = true;
            checkReady();
          },
          handleErr
        )
      );

      for (const colName of ["users", "criteria", "beers", "votes"]) {
        this.roomUnsubs.push(
          fs.onSnapshot(
            fs.collection(this.db, "tastings", tastingId, colName),
            (qSnap) => {
              this.snapshot[colName] = qSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
              this._readyFlags[colName] = true;
              checkReady();
            },
            handleErr
          )
        );
      }
    });
  }

  findTastingByInviteCode(code) {
    const norm = String(code || "").trim().toUpperCase();
    if (!norm) return null;
    return this.tastingsList.find((t) => String(t.inviteCode || "").toUpperCase() === norm) || null;
  }

  // --- Create a new independent tasting ("Neue Runde") ---

  async createTasting({
    title,
    description,
    adminName,
    adminPin,
    allowSelfRating,
    hideOtherBeersBeforeDraw,
    cloneCriteria = null,
  }) {
    const cleanTitle = title.trim();
    const cleanName = adminName.trim();
    const cleanPin = adminPin.trim();
    if (cleanTitle.length < 2) throw new Error("Titel muss mindestens 2 Zeichen lang sein.");
    if (cleanName.length < 2) throw new Error("Admin-Name muss mindestens 2 Zeichen lang sein.");
    if (cleanPin.length < 4) throw new Error("Die PIN muss mindestens 4 Zeichen lang sein.");

    const { doc, writeBatch } = this.fs;
    const batch = writeBatch(this.db);
    const now = nowIso();
    const tastingId = generateId("t");

    // Ensure unique invite code across all tastings
    let inviteCode = generateInviteCode();
    let tries = 0;
    while (this.findTastingByInviteCode(inviteCode) && tries < 10) {
      inviteCode = generateInviteCode();
      tries++;
    }

    const adminId = generateId("u");
    const pinHash = await hashPin(cleanPin);

    batch.set(doc(this.db, "tastings", tastingId), {
      title: cleanTitle,
      description: (description || "").trim(),
      inviteCode,
      status: "registration",
      allowSelfRating: Boolean(allowSelfRating),
      hideOtherBeersBeforeDraw: Boolean(hideOtherBeersBeforeDraw),
      activeBeerId: null,
      currentRound: 0,
      revealStage: 0,
      adminName: cleanName,
      createdAt: now,
    });

    batch.set(doc(this.db, "tastings", tastingId, "users", adminId), {
      name: cleanName,
      nameLower: cleanName.toLowerCase(),
      pinHash,
      isAdmin: true,
      createdAt: now,
    });

    const criteriaSeed =
      Array.isArray(cloneCriteria) && cloneCriteria.length > 0
        ? cloneCriteria.map((c, i) => ({
            name: c.name,
            description: c.description || "",
            weight: Number(c.weight) || 1.0,
            sortOrder: i + 1,
          }))
        : DEFAULT_CRITERIA;

    for (const c of criteriaSeed) {
      const cid = generateId("c");
      batch.set(doc(this.db, "tastings", tastingId, "criteria", cid), c);
    }

    await batch.commit();
    return { tastingId, userId: adminId, name: cleanName, isAdmin: true, inviteCode, title: cleanTitle };
  }

  async deleteTasting(me, tastingId) {
    this._assertAdmin(me);
    const targetId = tastingId || this.currentTastingId;
    if (!targetId) throw new Error("Keine Runde ausgewählt.");

    const { collection, doc, getDocs, writeBatch } = this.fs;
    const batch = writeBatch(this.db);
    for (const colName of ["users", "criteria", "beers", "votes"]) {
      const snap = await getDocs(collection(this.db, "tastings", targetId, colName));
      snap.docs.forEach((d) => batch.delete(d.ref));
    }
    batch.delete(doc(this.db, "tastings", targetId));
    await batch.commit();
    if (this.currentTastingId === targetId) {
      this.closeTasting();
    }
  }

  // --- Auth within active tasting ---

  async registerParticipant({ name, pin, inviteCode }) {
    const cleanName = name.trim();
    const cleanPin = pin.trim();
    const cleanCode = inviteCode.trim().toUpperCase();

    if (cleanName.length < 2) throw new Error("Bitte gib einen Namen mit mind. 2 Zeichen ein.");
    if (cleanPin.length < 4) throw new Error("Bitte wähle eine PIN mit mind. 4 Zeichen.");
    if (!this.snapshot.event) throw new Error("Tasting nicht gefunden.");
    if (cleanCode !== String(this.snapshot.event.inviteCode || "").toUpperCase()) {
      throw new Error("Der Einladungs-Code stimmt nicht.");
    }

    const exists = this.snapshot.users.some(
      (u) => (u.nameLower || u.name.toLowerCase()) === cleanName.toLowerCase()
    );
    if (exists) {
      throw new Error("Dieser Name ist bereits vergeben. Nutze 'Einloggen', falls du das bist.");
    }

    const userId = generateId("u");
    const pinHash = await hashPin(cleanPin);
    await this.fs.setDoc(this._subDoc("users", userId), {
      name: cleanName,
      nameLower: cleanName.toLowerCase(),
      pinHash,
      isAdmin: false,
      createdAt: nowIso(),
    });
    return { userId, name: cleanName, isAdmin: false };
  }

  async login({ name, pin }) {
    const cleanName = name.trim().toLowerCase();
    const cleanPin = pin.trim();
    const user = this.snapshot.users.find(
      (u) => (u.nameLower || u.name.toLowerCase()) === cleanName
    );
    if (!user || !(await verifyPin(cleanPin, user.pinHash))) {
      throw new Error("Name oder PIN ist falsch.");
    }
    return { userId: user.id, name: user.name, isAdmin: Boolean(user.isAdmin) };
  }

  // --- Beers (with optional compressed imageData) ---

  async createBeer(me, { name, brewery, style, abv, notes, imageData, ownerId }) {
    const cleanName = name.trim();
    if (!cleanName) throw new Error("Bitte gib einen Biernamen an.");
    const ev = this.snapshot.event;
    if (!ev) throw new Error("Tasting nicht gefunden.");
    if (ev.status === "finished") throw new Error("Das Tasting ist bereits beendet.");
    if (ev.status !== "registration" && !me.isAdmin) {
      throw new Error("Das Tasting läuft bereits. Bitte den Admin, noch ein Bier nachzutragen.");
    }

    const targetOwnerId = me.isAdmin && ownerId ? ownerId : me.id;
    const beerId = generateId("b");
    await this.fs.setDoc(this._subDoc("beers", beerId), {
      ownerId: targetOwnerId,
      name: cleanName,
      brewery: (brewery || "").trim(),
      style: (style || "").trim(),
      abv: (abv || "").trim(),
      notes: (notes || "").trim(),
      imageData: imageData || "",
      roundNumber: null,
      drawOrder: null,
      drawnAt: null,
      createdAt: nowIso(),
    });
    return { id: beerId };
  }

  async updateBeer(me, beerId, { name, brewery, style, abv, notes, imageData, ownerId }) {
    const cleanName = name.trim();
    if (!cleanName) throw new Error("Bitte gib einen Biernamen an.");
    const beer = this.snapshot.beers.find((b) => b.id === beerId);
    if (!beer) throw new Error("Bier nicht gefunden.");
    const ev = this.snapshot.event;

    if (!me.isAdmin) {
      if (beer.ownerId !== me.id) throw new Error("Du kannst nur deine eigenen Biere bearbeiten.");
      if (ev.status !== "registration") {
        throw new Error("Nach dem Start kann nur noch der Admin Biere ändern.");
      }
    }

    const updates = {
      name: cleanName,
      brewery: (brewery || "").trim(),
      style: (style || "").trim(),
      abv: (abv || "").trim(),
      notes: (notes || "").trim(),
    };
    if (imageData !== undefined) {
      updates.imageData = imageData || "";
    }
    if (me.isAdmin && ownerId && beer.drawOrder == null) {
      updates.ownerId = ownerId;
    }

    await this.fs.updateDoc(this._subDoc("beers", beerId), updates);
  }

  async deleteBeer(me, beerId) {
    const beer = this.snapshot.beers.find((b) => b.id === beerId);
    if (!beer) throw new Error("Bier nicht gefunden.");
    const ev = this.snapshot.event;

    if (!me.isAdmin) {
      if (beer.ownerId !== me.id) throw new Error("Du kannst nur deine eigenen Biere löschen.");
      if (ev.status !== "registration" || beer.drawOrder != null) {
        throw new Error("Dieses Bier kann nicht mehr gelöscht werden.");
      }
    }

    const batch = this.fs.writeBatch(this.db);
    batch.delete(this._subDoc("beers", beerId));
    for (const v of this.snapshot.votes) {
      if (v.beerId === beerId) batch.delete(this._subDoc("votes", v.id));
    }
    if (ev.activeBeerId === beerId) {
      batch.update(this._roomDoc(), { activeBeerId: null });
    }
    await batch.commit();
  }

  // --- Voting ---

  async submitVote(me, beerId, { ratings, comment }) {
    const ev = this.snapshot.event;
    if (!ev || ev.status !== "live") {
      throw new Error("Bewertungen sind nur während des Live-Tastings möglich.");
    }
    const beer = this.snapshot.beers.find((b) => b.id === beerId);
    if (!beer) throw new Error("Bier nicht gefunden.");
    if (beer.drawOrder == null) throw new Error("Dieses Bier wurde noch nicht ausgelost.");
    if (!ev.allowSelfRating && beer.ownerId === me.id) {
      throw new Error("Du kannst dein eigenes Bier nicht bewerten.");
    }

    const criteria = this.snapshot.criteria;
    if (criteria.length === 0) throw new Error("Es sind keine Bewertungsfaktoren definiert.");

    const cleanRatings = {};
    for (const c of criteria) {
      const stars = Number(ratings[c.id]);
      if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
        throw new Error("Bitte bewerte alle Faktoren mit 1 bis 5 Sternen.");
      }
      cleanRatings[c.id] = stars;
    }

    const voteDocId = `${beerId}__${me.id}`;
    await this.fs.setDoc(this._subDoc("votes", voteDocId), {
      beerId,
      userId: me.id,
      ratings: cleanRatings,
      comment: (comment || "").trim(),
      updatedAt: nowIso(),
    });
  }

  // --- Admin ---

  _assertAdmin(me) {
    if (!me || !me.isAdmin) throw new Error("Nur der Admin darf diese Aktion ausführen.");
  }

  async updateEvent(me, { title, description, allowSelfRating, hideOtherBeersBeforeDraw, regenerateInvite }) {
    this._assertAdmin(me);
    const updates = {};
    if (title !== undefined) {
      if (title.trim().length < 2) throw new Error("Titel zu kurz.");
      updates.title = title.trim();
    }
    if (description !== undefined) updates.description = description.trim();
    if (allowSelfRating !== undefined) updates.allowSelfRating = Boolean(allowSelfRating);
    if (hideOtherBeersBeforeDraw !== undefined) {
      updates.hideOtherBeersBeforeDraw = Boolean(hideOtherBeersBeforeDraw);
    }
    if (regenerateInvite) updates.inviteCode = generateInviteCode();

    await this.fs.updateDoc(this._roomDoc(), updates);
  }

  async addCriterion(me, { name, description, weight }) {
    this._assertAdmin(me);
    if (!name.trim()) throw new Error("Bitte gib einen Namen an.");
    const maxOrder = this.snapshot.criteria.reduce((m, c) => Math.max(m, c.sortOrder || 0), 0);
    const cid = generateId("c");
    await this.fs.setDoc(this._subDoc("criteria", cid), {
      name: name.trim(),
      description: (description || "").trim(),
      weight: Number(weight) || 1.0,
      sortOrder: maxOrder + 1,
    });
  }

  async updateCriterion(me, cid, { name, description, weight }) {
    this._assertAdmin(me);
    await this.fs.updateDoc(this._subDoc("criteria", cid), {
      name: name.trim(),
      description: (description || "").trim(),
      weight: Number(weight) || 1.0,
    });
  }

  async deleteCriterion(me, cid) {
    this._assertAdmin(me);
    if (this.snapshot.criteria.length <= 1) {
      throw new Error("Mindestens ein Bewertungsfaktor muss bleiben.");
    }
    await this.fs.deleteDoc(this._subDoc("criteria", cid));
  }

  async reorderCriteria(me, orderedIds) {
    this._assertAdmin(me);
    const batch = this.fs.writeBatch(this.db);
    orderedIds.forEach((cid, idx) => {
      batch.update(this._subDoc("criteria", cid), { sortOrder: idx + 1 });
    });
    await batch.commit();
  }

  async resetUserPin(me, userId, newPin) {
    this._assertAdmin(me);
    if (newPin.trim().length < 4) throw new Error("Die PIN muss mindestens 4 Zeichen lang sein.");
    const pinHash = await hashPin(newPin.trim());
    await this.fs.updateDoc(this._subDoc("users", userId), { pinHash });
  }

  async deleteParticipant(me, userId) {
    this._assertAdmin(me);
    const target = this.snapshot.users.find((u) => u.id === userId);
    if (!target) throw new Error("Teilnehmer nicht gefunden.");
    if (target.isAdmin) throw new Error("Der Admin kann nicht gelöscht werden.");

    const batch = this.fs.writeBatch(this.db);
    batch.delete(this._subDoc("users", userId));

    const userBeerIds = new Set();
    for (const b of this.snapshot.beers) {
      if (b.ownerId === userId) {
        userBeerIds.add(b.id);
        batch.delete(this._subDoc("beers", b.id));
      }
    }
    for (const v of this.snapshot.votes) {
      if (v.userId === userId || userBeerIds.has(v.beerId)) {
        batch.delete(this._subDoc("votes", v.id));
      }
    }
    if (this.snapshot.event && userBeerIds.has(this.snapshot.event.activeBeerId)) {
      batch.update(this._roomDoc(), { activeBeerId: null });
    }
    await batch.commit();
  }

  async startTasting(me) {
    this._assertAdmin(me);
    if (this.snapshot.beers.length < 1) throw new Error("Es muss mindestens ein Bier angemeldet sein.");
    if (this.snapshot.criteria.length < 1) throw new Error("Es muss mindestens ein Bewertungsfaktor existieren.");
    await this.fs.updateDoc(this._roomDoc(), { status: "live" });
  }

  async reopenRegistration(me) {
    this._assertAdmin(me);
    await this.fs.updateDoc(this._roomDoc(), { status: "registration" });
  }

  async setActiveBeer(me, beerId) {
    this._assertAdmin(me);
    const beer = this.snapshot.beers.find((b) => b.id === beerId && b.drawOrder != null);
    if (!beer) throw new Error("Nur bereits ausgeloste Biere können aktiviert werden.");
    await this.fs.updateDoc(this._roomDoc(), { activeBeerId: beerId, status: "live" });
  }

  async drawNextBeer(me) {
    this._assertAdmin(me);
    const ev = this.snapshot.event;
    if (!ev) throw new Error("Tasting nicht gefunden.");
    if (ev.status === "finished") throw new Error("Das Tasting ist bereits beendet.");

    const result = pickNextBeer(this.snapshot.beers, ev.currentRound || 0);
    if (!result) throw new Error("Alle angemeldeten Biere wurden bereits ausgelost!");

    const batch = this.fs.writeBatch(this.db);
    batch.update(this._subDoc("beers", result.beerId), {
      roundNumber: result.roundNumber,
      drawOrder: result.drawOrder,
      drawnAt: nowIso(),
    });
    batch.update(this._roomDoc(), {
      status: "live",
      activeBeerId: result.beerId,
      currentRound: result.roundNumber,
    });
    await batch.commit();

    const beer = this.snapshot.beers.find((b) => b.id === result.beerId);
    const owner = this.snapshot.users.find((u) => u.id === result.ownerId);
    return {
      id: result.beerId,
      name: beer?.name || "Bier",
      ownerName: owner?.name || "Unbekannt",
      roundNumber: result.roundNumber,
      drawOrder: result.drawOrder,
    };
  }

  async finishTasting(me) {
    this._assertAdmin(me);
    await this.fs.updateDoc(this._roomDoc(), { status: "finished", revealStage: 0 });
  }

  async setRevealStage(me, stage) {
    this._assertAdmin(me);
    await this.fs.updateDoc(this._roomDoc(), { revealStage: Number(stage) });
  }

  async resetTasting(me) {
    this._assertAdmin(me);
    const batch = this.fs.writeBatch(this.db);
    for (const v of this.snapshot.votes) {
      batch.delete(this._subDoc("votes", v.id));
    }
    for (const b of this.snapshot.beers) {
      batch.update(this._subDoc("beers", b.id), {
        roundNumber: null,
        drawOrder: null,
        drawnAt: null,
      });
    }
    batch.update(this._roomDoc(), {
      status: "registration",
      activeBeerId: null,
      currentRound: 0,
      revealStage: 0,
    });
    await batch.commit();
  }
}

// ---------------------------------------------------------------------------
// Local Demo Backend (Multi-Tasting in localStorage)
// ---------------------------------------------------------------------------

export class LocalDemoBackend {
  constructor() {
    this.mode = "demo";
    this._listeners = new Set();
    this._tastingsListeners = new Set();
    this._errorListeners = new Set();
    this.currentTastingId = null;
    this.db = this._load(); // { tastings: { [id]: { event, users, criteria, beers, votes } } }
  }

  _load() {
    try {
      const raw = localStorage.getItem(DEMO_STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return { tastings: {} };
  }

  _save() {
    localStorage.setItem(DEMO_STORAGE_KEY, JSON.stringify(this.db));
    for (const fn of this._tastingsListeners) fn(this.getTastings());
    for (const fn of this._listeners) fn(this.getRawSnapshot());
  }

  _room() {
    return this.currentTastingId ? this.db.tastings[this.currentTastingId] || null : null;
  }

  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  onTastingsChange(fn) {
    this._tastingsListeners.add(fn);
    return () => this._tastingsListeners.delete(fn);
  }

  onError(fn) {
    this._errorListeners.add(fn);
    return () => this._errorListeners.delete(fn);
  }

  getTastings() {
    return Object.entries(this.db.tastings)
      .map(([id, data]) => ({ id, ...data.event }))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  }

  getRawSnapshot() {
    const room = this._room();
    if (!room) {
      return { tastingId: this.currentTastingId, event: null, users: [], criteria: [], beers: [], votes: [] };
    }
    return JSON.parse(JSON.stringify({ tastingId: this.currentTastingId, ...room }));
  }

  async connect() {
    for (const fn of this._tastingsListeners) fn(this.getTastings());
  }

  closeTasting() {
    this.currentTastingId = null;
    for (const fn of this._listeners) fn(this.getRawSnapshot());
  }

  async openTasting(tastingId) {
    this.currentTastingId = tastingId;
    const snap = this.getRawSnapshot();
    for (const fn of this._listeners) fn(snap);
    return snap;
  }

  findTastingByInviteCode(code) {
    const norm = String(code || "").trim().toUpperCase();
    return this.getTastings().find((t) => String(t.inviteCode || "").toUpperCase() === norm) || null;
  }

  async createTasting({
    title,
    description,
    adminName,
    adminPin,
    allowSelfRating,
    hideOtherBeersBeforeDraw,
    cloneCriteria = null,
  }) {
    if (title.trim().length < 2) throw new Error("Titel muss mindestens 2 Zeichen lang sein.");
    if (adminName.trim().length < 2) throw new Error("Admin-Name muss mindestens 2 Zeichen lang sein.");
    if (adminPin.trim().length < 4) throw new Error("Die PIN muss mindestens 4 Zeichen lang sein.");

    const now = nowIso();
    const tastingId = generateId("t");
    const inviteCode = generateInviteCode();
    const adminId = generateId("u");

    const criteriaSeed =
      Array.isArray(cloneCriteria) && cloneCriteria.length > 0
        ? cloneCriteria.map((c, i) => ({
            id: generateId("c"),
            name: c.name,
            description: c.description || "",
            weight: Number(c.weight) || 1.0,
            sortOrder: i + 1,
          }))
        : DEFAULT_CRITERIA.map((c) => ({ id: generateId("c"), ...c }));

    this.db.tastings[tastingId] = {
      event: {
        id: tastingId,
        title: title.trim(),
        description: (description || "").trim(),
        inviteCode,
        status: "registration",
        allowSelfRating: Boolean(allowSelfRating),
        hideOtherBeersBeforeDraw: Boolean(hideOtherBeersBeforeDraw),
        activeBeerId: null,
        currentRound: 0,
        revealStage: 0,
        adminName: adminName.trim(),
        createdAt: now,
      },
      users: [
        {
          id: adminId,
          name: adminName.trim(),
          nameLower: adminName.trim().toLowerCase(),
          pinHash: await hashPin(adminPin.trim()),
          isAdmin: true,
          createdAt: now,
        },
      ],
      criteria: criteriaSeed,
      beers: [],
      votes: [],
    };
    this._save();
    return { tastingId, userId: adminId, name: adminName.trim(), isAdmin: true, inviteCode, title: title.trim() };
  }

  async deleteTasting(_me, tastingId) {
    const targetId = tastingId || this.currentTastingId;
    delete this.db.tastings[targetId];
    if (this.currentTastingId === targetId) this.currentTastingId = null;
    this._save();
  }

  async registerParticipant({ name, pin, inviteCode }) {
    const room = this._room();
    const cleanName = name.trim();
    if (!room) throw new Error("Tasting nicht gefunden.");
    if (cleanName.length < 2) throw new Error("Name zu kurz.");
    if (pin.trim().length < 4) throw new Error("PIN muss mind. 4 Zeichen haben.");
    if (inviteCode.trim().toUpperCase() !== room.event.inviteCode.toUpperCase()) {
      throw new Error("Der Einladungs-Code stimmt nicht.");
    }
    if (room.users.some((u) => u.nameLower === cleanName.toLowerCase())) {
      throw new Error("Dieser Name ist bereits vergeben.");
    }
    const id = generateId("u");
    room.users.push({
      id,
      name: cleanName,
      nameLower: cleanName.toLowerCase(),
      pinHash: await hashPin(pin.trim()),
      isAdmin: false,
      createdAt: nowIso(),
    });
    this._save();
    return { userId: id, name: cleanName, isAdmin: false };
  }

  async login({ name, pin }) {
    const room = this._room();
    const user = room?.users.find((u) => u.nameLower === name.trim().toLowerCase());
    if (!user || !(await verifyPin(pin.trim(), user.pinHash))) {
      throw new Error("Name oder PIN ist falsch.");
    }
    return { userId: user.id, name: user.name, isAdmin: Boolean(user.isAdmin) };
  }

  async createBeer(me, { name, brewery, style, abv, notes, imageData, ownerId }) {
    const room = this._room();
    if (!name.trim()) throw new Error("Bitte gib einen Biernamen an.");
    const id = generateId("b");
    room.beers.push({
      id,
      ownerId: me.isAdmin && ownerId ? ownerId : me.id,
      name: name.trim(),
      brewery: (brewery || "").trim(),
      style: (style || "").trim(),
      abv: (abv || "").trim(),
      notes: (notes || "").trim(),
      imageData: imageData || "",
      roundNumber: null,
      drawOrder: null,
      drawnAt: null,
      createdAt: nowIso(),
    });
    this._save();
    return { id };
  }

  async updateBeer(me, beerId, { name, brewery, style, abv, notes, imageData, ownerId }) {
    const room = this._room();
    const b = room.beers.find((x) => x.id === beerId);
    if (!b) throw new Error("Bier nicht gefunden.");
    b.name = name.trim();
    b.brewery = (brewery || "").trim();
    b.style = (style || "").trim();
    b.abv = (abv || "").trim();
    b.notes = (notes || "").trim();
    if (imageData !== undefined) b.imageData = imageData || "";
    if (me.isAdmin && ownerId && b.drawOrder == null) b.ownerId = ownerId;
    this._save();
  }

  async deleteBeer(_me, beerId) {
    const room = this._room();
    room.beers = room.beers.filter((b) => b.id !== beerId);
    room.votes = room.votes.filter((v) => v.beerId !== beerId);
    if (room.event.activeBeerId === beerId) room.event.activeBeerId = null;
    this._save();
  }

  async submitVote(me, beerId, { ratings, comment }) {
    const room = this._room();
    const beer = room.beers.find((b) => b.id === beerId);
    if (room.event.status !== "live") throw new Error("Nur während Live-Tasting möglich.");
    if (!beer || beer.drawOrder == null) throw new Error("Bier noch nicht ausgelost.");
    if (!room.event.allowSelfRating && beer.ownerId === me.id) {
      throw new Error("Du kannst dein eigenes Bier nicht bewerten.");
    }
    const cleanRatings = {};
    for (const c of room.criteria) {
      const s = Number(ratings[c.id]);
      if (!Number.isInteger(s) || s < 1 || s > 5) throw new Error("Bitte alle Faktoren bewerten.");
      cleanRatings[c.id] = s;
    }
    const id = `${beerId}__${me.id}`;
    room.votes = room.votes.filter((v) => v.id !== id);
    room.votes.push({
      id,
      beerId,
      userId: me.id,
      ratings: cleanRatings,
      comment: (comment || "").trim(),
      updatedAt: nowIso(),
    });
    this._save();
  }

  async updateEvent(_me, { title, description, allowSelfRating, hideOtherBeersBeforeDraw, regenerateInvite }) {
    const room = this._room();
    if (title !== undefined) room.event.title = title.trim();
    if (description !== undefined) room.event.description = description.trim();
    if (allowSelfRating !== undefined) room.event.allowSelfRating = Boolean(allowSelfRating);
    if (hideOtherBeersBeforeDraw !== undefined) {
      room.event.hideOtherBeersBeforeDraw = Boolean(hideOtherBeersBeforeDraw);
    }
    if (regenerateInvite) room.event.inviteCode = generateInviteCode();
    this._save();
  }

  async addCriterion(_me, { name, description, weight }) {
    const room = this._room();
    const maxOrder = room.criteria.reduce((m, c) => Math.max(m, c.sortOrder || 0), 0);
    room.criteria.push({
      id: generateId("c"),
      name: name.trim(),
      description: (description || "").trim(),
      weight: Number(weight) || 1.0,
      sortOrder: maxOrder + 1,
    });
    this._save();
  }

  async updateCriterion(_me, cid, { name, description, weight }) {
    const room = this._room();
    const c = room.criteria.find((x) => x.id === cid);
    if (c) {
      c.name = name.trim();
      c.description = (description || "").trim();
      c.weight = Number(weight) || 1.0;
    }
    this._save();
  }

  async deleteCriterion(_me, cid) {
    const room = this._room();
    if (room.criteria.length <= 1) throw new Error("Mindestens ein Faktor muss bleiben.");
    room.criteria = room.criteria.filter((c) => c.id !== cid);
    this._save();
  }

  async reorderCriteria(_me, ids) {
    const room = this._room();
    ids.forEach((cid, idx) => {
      const c = room.criteria.find((x) => x.id === cid);
      if (c) c.sortOrder = idx + 1;
    });
    this._save();
  }

  async resetUserPin(_me, userId, newPin) {
    const room = this._room();
    const u = room.users.find((x) => x.id === userId);
    if (u) u.pinHash = await hashPin(newPin.trim());
    this._save();
  }

  async deleteParticipant(_me, userId) {
    const room = this._room();
    const beerIds = new Set(room.beers.filter((b) => b.ownerId === userId).map((b) => b.id));
    room.users = room.users.filter((u) => u.id !== userId);
    room.beers = room.beers.filter((b) => b.ownerId !== userId);
    room.votes = room.votes.filter((v) => v.userId !== userId && !beerIds.has(v.beerId));
    if (beerIds.has(room.event.activeBeerId)) room.event.activeBeerId = null;
    this._save();
  }

  async startTasting() {
    const room = this._room();
    if (room.beers.length < 1) throw new Error("Mindestens ein Bier anmelden.");
    room.event.status = "live";
    this._save();
  }

  async reopenRegistration() {
    const room = this._room();
    room.event.status = "registration";
    this._save();
  }

  async setActiveBeer(_me, beerId) {
    const room = this._room();
    room.event.activeBeerId = beerId;
    room.event.status = "live";
    this._save();
  }

  async drawNextBeer() {
    const room = this._room();
    const res = pickNextBeer(room.beers, room.event.currentRound || 0);
    if (!res) throw new Error("Alle Biere wurden bereits ausgelost!");
    const beer = room.beers.find((b) => b.id === res.beerId);
    const owner = room.users.find((u) => u.id === res.ownerId);
    beer.roundNumber = res.roundNumber;
    beer.drawOrder = res.drawOrder;
    beer.drawnAt = nowIso();
    room.event.status = "live";
    room.event.activeBeerId = res.beerId;
    room.event.currentRound = res.roundNumber;
    this._save();
    return {
      id: res.beerId,
      name: beer.name,
      ownerName: owner?.name || "Unbekannt",
      roundNumber: res.roundNumber,
      drawOrder: res.drawOrder,
    };
  }

  async finishTasting() {
    const room = this._room();
    room.event.status = "finished";
    room.event.revealStage = 0;
    this._save();
  }

  async setRevealStage(_me, stage) {
    const room = this._room();
    room.event.revealStage = Number(stage);
    this._save();
  }

  async resetTasting() {
    const room = this._room();
    room.votes = [];
    for (const b of room.beers) {
      b.roundNumber = null;
      b.drawOrder = null;
      b.drawnAt = null;
    }
    room.event.status = "registration";
    room.event.activeBeerId = null;
    room.event.currentRound = 0;
    room.event.revealStage = 0;
    this._save();
  }
}
