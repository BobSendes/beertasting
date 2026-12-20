/**
 * Unified data backend with two modes:
 * 1. FirestoreBackend (default when docs/firebase-config.js is configured) – true real-time sync via onSnapshot.
 * 2. LocalDemoBackend (fallback preview when Firebase is not yet configured) – localStorage in browser.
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

const DEMO_STORAGE_KEY = "hopfenrunde_local_demo_v1";

function nowIso() {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// Firebase Firestore Backend (Real-Time Multi-Device Sync)
// ---------------------------------------------------------------------------

export class FirestoreBackend {
  constructor(firebaseConfig) {
    this.mode = "firebase";
    this.config = firebaseConfig;
    this.db = null;
    this.fs = null;
    this.unsubs = [];
    this.snapshot = {
      event: null,
      users: [],
      criteria: [],
      beers: [],
      votes: [],
    };
    this._readyFlags = { event: false, users: false, criteria: false, beers: false, votes: false };
    this._listeners = new Set();
    this._errorListeners = new Set();
  }

  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  onError(fn) {
    this._errorListeners.add(fn);
    return () => this._errorListeners.delete(fn);
  }

  _emit() {
    if (!Object.values(this._readyFlags).every(Boolean)) return;
    for (const fn of this._listeners) fn(this.getRawSnapshot());
  }

  _emitError(err) {
    console.error("Firestore error:", err);
    for (const fn of this._errorListeners) fn(err);
  }

  getRawSnapshot() {
    return {
      event: this.snapshot.event,
      users: [...this.snapshot.users],
      criteria: [...this.snapshot.criteria],
      beers: [...this.snapshot.beers],
      votes: [...this.snapshot.votes],
    };
  }

  async connect() {
    const [{ initializeApp }, fs] = await Promise.all([
      import("https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js"),
      import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js"),
    ]);

    const app = initializeApp(this.config);
    this.db = fs.getFirestore(app);
    this.fs = fs;

    return new Promise((resolve, reject) => {
      let resolved = false;
      const checkReady = () => {
        if (!resolved && Object.values(this._readyFlags).every(Boolean)) {
          resolved = true;
          resolve();
        }
        this._emit();
      };

      const handleErr = (err) => {
        this._emitError(err);
        if (!resolved) {
          resolved = true;
          reject(err);
        }
      };

      this.unsubs.push(
        fs.onSnapshot(
          fs.doc(this.db, "meta", "event"),
          (snap) => {
            this.snapshot.event = snap.exists() ? snap.data() : null;
            this._readyFlags.event = true;
            checkReady();
          },
          handleErr
        )
      );

      const bindCol = (name) => {
        this.unsubs.push(
          fs.onSnapshot(
            fs.collection(this.db, name),
            (qSnap) => {
              this.snapshot[name] = qSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
              this._readyFlags[name] = true;
              checkReady();
            },
            handleErr
          )
        );
      };

      bindCol("users");
      bindCol("criteria");
      bindCol("beers");
      bindCol("votes");
    });
  }

  destroy() {
    for (const u of this.unsubs) u();
    this.unsubs = [];
  }

  // --- Setup & Auth ---

  async setupEvent({ title, description, adminName, adminPin, allowSelfRating }) {
    const cleanTitle = title.trim();
    const cleanName = adminName.trim();
    const cleanPin = adminPin.trim();
    if (cleanTitle.length < 2) throw new Error("Titel muss mindestens 2 Zeichen lang sein.");
    if (cleanName.length < 2) throw new Error("Admin-Name muss mindestens 2 Zeichen lang sein.");
    if (cleanPin.length < 4) throw new Error("Die PIN muss mindestens 4 Zeichen lang sein.");

    if (this.snapshot.event) {
      throw new Error("Das Tasting wurde bereits eingerichtet.");
    }

    const { doc, writeBatch } = this.fs;
    const batch = writeBatch(this.db);
    const now = nowIso();
    const inviteCode = generateInviteCode();
    const adminId = generateId("u");
    const pinHash = await hashPin(cleanPin);

    batch.set(doc(this.db, "meta", "event"), {
      title: cleanTitle,
      description: (description || "").trim(),
      inviteCode,
      status: "registration",
      allowSelfRating: Boolean(allowSelfRating),
      activeBeerId: null,
      currentRound: 0,
      revealStage: 0,
      createdAt: now,
    });

    batch.set(doc(this.db, "users", adminId), {
      name: cleanName,
      nameLower: cleanName.toLowerCase(),
      pinHash,
      isAdmin: true,
      createdAt: now,
    });

    for (const c of DEFAULT_CRITERIA) {
      const cid = generateId("c");
      batch.set(doc(this.db, "criteria", cid), c);
    }

    await batch.commit();
    return { userId: adminId, name: cleanName, isAdmin: true, inviteCode };
  }

  async registerParticipant({ name, pin, inviteCode }) {
    const cleanName = name.trim();
    const cleanPin = pin.trim();
    const cleanCode = inviteCode.trim().toUpperCase();

    if (cleanName.length < 2) throw new Error("Bitte gib einen Namen mit mind. 2 Zeichen ein.");
    if (cleanPin.length < 4) throw new Error("Bitte wähle eine PIN mit mind. 4 Zeichen.");
    if (!this.snapshot.event) throw new Error("Noch kein Tasting eingerichtet.");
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
    await this.fs.setDoc(this.fs.doc(this.db, "users", userId), {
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

  // --- Beers ---

  async createBeer(me, { name, brewery, style, abv, notes, ownerId }) {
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
    await this.fs.setDoc(this.fs.doc(this.db, "beers", beerId), {
      ownerId: targetOwnerId,
      name: cleanName,
      brewery: (brewery || "").trim(),
      style: (style || "").trim(),
      abv: (abv || "").trim(),
      notes: (notes || "").trim(),
      roundNumber: null,
      drawOrder: null,
      drawnAt: null,
      createdAt: nowIso(),
    });
    return { id: beerId };
  }

  async updateBeer(me, beerId, { name, brewery, style, abv, notes, ownerId }) {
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
    if (me.isAdmin && ownerId && beer.drawOrder == null) {
      updates.ownerId = ownerId;
    }

    await this.fs.updateDoc(this.fs.doc(this.db, "beers", beerId), updates);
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

    const { doc, writeBatch } = this.fs;
    const batch = writeBatch(this.db);
    batch.delete(doc(this.db, "beers", beerId));

    // Delete votes for this beer
    for (const v of this.snapshot.votes) {
      if (v.beerId === beerId) {
        batch.delete(doc(this.db, "votes", v.id));
      }
    }

    if (ev.activeBeerId === beerId) {
      batch.update(doc(this.db, "meta", "event"), { activeBeerId: null });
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
    await this.fs.setDoc(this.fs.doc(this.db, "votes", voteDocId), {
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

  async updateEvent(me, { title, description, allowSelfRating, regenerateInvite }) {
    this._assertAdmin(me);
    const updates = {};
    if (title !== undefined) {
      if (title.trim().length < 2) throw new Error("Titel zu kurz.");
      updates.title = title.trim();
    }
    if (description !== undefined) updates.description = description.trim();
    if (allowSelfRating !== undefined) updates.allowSelfRating = Boolean(allowSelfRating);
    if (regenerateInvite) updates.inviteCode = generateInviteCode();

    await this.fs.updateDoc(this.fs.doc(this.db, "meta", "event"), updates);
  }

  async addCriterion(me, { name, description, weight }) {
    this._assertAdmin(me);
    if (!name.trim()) throw new Error("Bitte gib einen Namen an.");
    const maxOrder = this.snapshot.criteria.reduce((m, c) => Math.max(m, c.sortOrder || 0), 0);
    const cid = generateId("c");
    await this.fs.setDoc(this.fs.doc(this.db, "criteria", cid), {
      name: name.trim(),
      description: (description || "").trim(),
      weight: Number(weight) || 1.0,
      sortOrder: maxOrder + 1,
    });
  }

  async updateCriterion(me, cid, { name, description, weight }) {
    this._assertAdmin(me);
    await this.fs.updateDoc(this.fs.doc(this.db, "criteria", cid), {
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
    await this.fs.deleteDoc(this.fs.doc(this.db, "criteria", cid));
  }

  async reorderCriteria(me, orderedIds) {
    this._assertAdmin(me);
    const { doc, writeBatch } = this.fs;
    const batch = writeBatch(this.db);
    orderedIds.forEach((cid, idx) => {
      batch.update(doc(this.db, "criteria", cid), { sortOrder: idx + 1 });
    });
    await batch.commit();
  }

  async resetUserPin(me, userId, newPin) {
    this._assertAdmin(me);
    if (newPin.trim().length < 4) throw new Error("Die PIN muss mindestens 4 Zeichen lang sein.");
    const pinHash = await hashPin(newPin.trim());
    await this.fs.updateDoc(this.fs.doc(this.db, "users", userId), { pinHash });
  }

  async deleteParticipant(me, userId) {
    this._assertAdmin(me);
    const target = this.snapshot.users.find((u) => u.id === userId);
    if (!target) throw new Error("Teilnehmer nicht gefunden.");
    if (target.isAdmin) throw new Error("Der Admin kann nicht gelöscht werden.");

    const { doc, writeBatch } = this.fs;
    const batch = writeBatch(this.db);
    batch.delete(doc(this.db, "users", userId));

    const userBeerIds = new Set();
    for (const b of this.snapshot.beers) {
      if (b.ownerId === userId) {
        userBeerIds.add(b.id);
        batch.delete(doc(this.db, "beers", b.id));
      }
    }
    for (const v of this.snapshot.votes) {
      if (v.userId === userId || userBeerIds.has(v.beerId)) {
        batch.delete(doc(this.db, "votes", v.id));
      }
    }
    if (this.snapshot.event && userBeerIds.has(this.snapshot.event.activeBeerId)) {
      batch.update(doc(this.db, "meta", "event"), { activeBeerId: null });
    }
    await batch.commit();
  }

  async startTasting(me) {
    this._assertAdmin(me);
    if (this.snapshot.beers.length < 1) {
      throw new Error("Es muss mindestens ein Bier angemeldet sein.");
    }
    if (this.snapshot.criteria.length < 1) {
      throw new Error("Es muss mindestens ein Bewertungsfaktor existieren.");
    }
    await this.fs.updateDoc(this.fs.doc(this.db, "meta", "event"), { status: "live" });
  }

  async reopenRegistration(me) {
    this._assertAdmin(me);
    await this.fs.updateDoc(this.fs.doc(this.db, "meta", "event"), { status: "registration" });
  }

  async drawNextBeer(me) {
    this._assertAdmin(me);
    const ev = this.snapshot.event;
    if (!ev) throw new Error("Tasting nicht gefunden.");
    if (ev.status === "finished") throw new Error("Das Tasting ist bereits beendet.");

    const result = pickNextBeer(this.snapshot.beers, ev.currentRound || 0);
    if (!result) throw new Error("Alle angemeldeten Biere wurden bereits ausgelost!");

    const { doc, writeBatch } = this.fs;
    const batch = writeBatch(this.db);
    batch.update(doc(this.db, "beers", result.beerId), {
      roundNumber: result.roundNumber,
      drawOrder: result.drawOrder,
      drawnAt: nowIso(),
    });
    batch.update(doc(this.db, "meta", "event"), {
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
    await this.fs.updateDoc(this.fs.doc(this.db, "meta", "event"), {
      status: "finished",
      revealStage: 0,
    });
  }

  async setRevealStage(me, stage) {
    this._assertAdmin(me);
    await this.fs.updateDoc(this.fs.doc(this.db, "meta", "event"), {
      revealStage: Number(stage),
    });
  }

  async resetTasting(me) {
    this._assertAdmin(me);
    const { doc, writeBatch } = this.fs;
    const batch = writeBatch(this.db);

    for (const v of this.snapshot.votes) {
      batch.delete(doc(this.db, "votes", v.id));
    }
    for (const b of this.snapshot.beers) {
      batch.update(doc(this.db, "beers", b.id), {
        roundNumber: null,
        drawOrder: null,
        drawnAt: null,
      });
    }
    batch.update(doc(this.db, "meta", "event"), {
      status: "registration",
      activeBeerId: null,
      currentRound: 0,
      revealStage: 0,
    });
    await batch.commit();
  }
}

// ---------------------------------------------------------------------------
// Local Demo Backend (for previewing without Firebase config yet)
// ---------------------------------------------------------------------------

export class LocalDemoBackend {
  constructor() {
    this.mode = "demo";
    this._listeners = new Set();
    this._errorListeners = new Set();
    this.snapshot = this._load();
  }

  _load() {
    try {
      const raw = localStorage.getItem(DEMO_STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return { event: null, users: [], criteria: [], beers: [], votes: [] };
  }

  _save() {
    localStorage.setItem(DEMO_STORAGE_KEY, JSON.stringify(this.snapshot));
    for (const fn of this._listeners) fn(this.getRawSnapshot());
  }

  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  onError(fn) {
    this._errorListeners.add(fn);
    return () => this._errorListeners.delete(fn);
  }

  getRawSnapshot() {
    return JSON.parse(JSON.stringify(this.snapshot));
  }

  async connect() {
    for (const fn of this._listeners) fn(this.getRawSnapshot());
  }

  destroy() {}

  async setupEvent({ title, description, adminName, adminPin, allowSelfRating }) {
    if (title.trim().length < 2) throw new Error("Titel muss mindestens 2 Zeichen lang sein.");
    if (adminName.trim().length < 2) throw new Error("Admin-Name muss mindestens 2 Zeichen lang sein.");
    if (adminPin.trim().length < 4) throw new Error("Die PIN muss mindestens 4 Zeichen lang sein.");
    const now = nowIso();
    const inviteCode = generateInviteCode();
    const adminId = generateId("u");
    this.snapshot = {
      event: {
        title: title.trim(),
        description: (description || "").trim(),
        inviteCode,
        status: "registration",
        allowSelfRating: Boolean(allowSelfRating),
        activeBeerId: null,
        currentRound: 0,
        revealStage: 0,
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
      criteria: DEFAULT_CRITERIA.map((c) => ({ id: generateId("c"), ...c })),
      beers: [],
      votes: [],
    };
    this._save();
    return { userId: adminId, name: adminName.trim(), isAdmin: true, inviteCode };
  }

  async registerParticipant({ name, pin, inviteCode }) {
    const cleanName = name.trim();
    if (cleanName.length < 2) throw new Error("Name zu kurz.");
    if (pin.trim().length < 4) throw new Error("PIN muss mind. 4 Zeichen haben.");
    if (!this.snapshot.event) throw new Error("Noch kein Tasting eingerichtet.");
    if (inviteCode.trim().toUpperCase() !== this.snapshot.event.inviteCode.toUpperCase()) {
      throw new Error("Der Einladungs-Code stimmt nicht.");
    }
    if (this.snapshot.users.some((u) => u.nameLower === cleanName.toLowerCase())) {
      throw new Error("Dieser Name ist bereits vergeben.");
    }
    const id = generateId("u");
    this.snapshot.users.push({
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
    const user = this.snapshot.users.find((u) => u.nameLower === name.trim().toLowerCase());
    if (!user || !(await verifyPin(pin.trim(), user.pinHash))) {
      throw new Error("Name oder PIN ist falsch.");
    }
    return { userId: user.id, name: user.name, isAdmin: Boolean(user.isAdmin) };
  }

  async createBeer(me, { name, brewery, style, abv, notes, ownerId }) {
    if (!name.trim()) throw new Error("Bitte gib einen Biernamen an.");
    const id = generateId("b");
    this.snapshot.beers.push({
      id,
      ownerId: me.isAdmin && ownerId ? ownerId : me.id,
      name: name.trim(),
      brewery: (brewery || "").trim(),
      style: (style || "").trim(),
      abv: (abv || "").trim(),
      notes: (notes || "").trim(),
      roundNumber: null,
      drawOrder: null,
      drawnAt: null,
      createdAt: nowIso(),
    });
    this._save();
    return { id };
  }

  async updateBeer(me, beerId, { name, brewery, style, abv, notes, ownerId }) {
    const b = this.snapshot.beers.find((x) => x.id === beerId);
    if (!b) throw new Error("Bier nicht gefunden.");
    b.name = name.trim();
    b.brewery = (brewery || "").trim();
    b.style = (style || "").trim();
    b.abv = (abv || "").trim();
    b.notes = (notes || "").trim();
    if (me.isAdmin && ownerId && b.drawOrder == null) b.ownerId = ownerId;
    this._save();
  }

  async deleteBeer(me, beerId) {
    this.snapshot.beers = this.snapshot.beers.filter((b) => b.id !== beerId);
    this.snapshot.votes = this.snapshot.votes.filter((v) => v.beerId !== beerId);
    if (this.snapshot.event?.activeBeerId === beerId) this.snapshot.event.activeBeerId = null;
    this._save();
  }

  async submitVote(me, beerId, { ratings, comment }) {
    const ev = this.snapshot.event;
    const beer = this.snapshot.beers.find((b) => b.id === beerId);
    if (!ev || ev.status !== "live") throw new Error("Nur während Live-Tasting möglich.");
    if (!beer || beer.drawOrder == null) throw new Error("Bier noch nicht ausgelost.");
    if (!ev.allowSelfRating && beer.ownerId === me.id) {
      throw new Error("Du kannst dein eigenes Bier nicht bewerten.");
    }
    const cleanRatings = {};
    for (const c of this.snapshot.criteria) {
      const s = Number(ratings[c.id]);
      if (!Number.isInteger(s) || s < 1 || s > 5) throw new Error("Bitte alle Faktoren bewerten.");
      cleanRatings[c.id] = s;
    }
    const id = `${beerId}__${me.id}`;
    this.snapshot.votes = this.snapshot.votes.filter((v) => v.id !== id);
    this.snapshot.votes.push({
      id,
      beerId,
      userId: me.id,
      ratings: cleanRatings,
      comment: (comment || "").trim(),
      updatedAt: nowIso(),
    });
    this._save();
  }

  async updateEvent(me, { title, description, allowSelfRating, regenerateInvite }) {
    if (title !== undefined) this.snapshot.event.title = title.trim();
    if (description !== undefined) this.snapshot.event.description = description.trim();
    if (allowSelfRating !== undefined) this.snapshot.event.allowSelfRating = Boolean(allowSelfRating);
    if (regenerateInvite) this.snapshot.event.inviteCode = generateInviteCode();
    this._save();
  }

  async addCriterion(me, { name, description, weight }) {
    const maxOrder = this.snapshot.criteria.reduce((m, c) => Math.max(m, c.sortOrder || 0), 0);
    this.snapshot.criteria.push({
      id: generateId("c"),
      name: name.trim(),
      description: (description || "").trim(),
      weight: Number(weight) || 1.0,
      sortOrder: maxOrder + 1,
    });
    this._save();
  }

  async updateCriterion(me, cid, { name, description, weight }) {
    const c = this.snapshot.criteria.find((x) => x.id === cid);
    if (c) {
      c.name = name.trim();
      c.description = (description || "").trim();
      c.weight = Number(weight) || 1.0;
    }
    this._save();
  }

  async deleteCriterion(me, cid) {
    if (this.snapshot.criteria.length <= 1) throw new Error("Mindestens ein Faktor muss bleiben.");
    this.snapshot.criteria = this.snapshot.criteria.filter((c) => c.id !== cid);
    this._save();
  }

  async reorderCriteria(me, ids) {
    ids.forEach((cid, idx) => {
      const c = this.snapshot.criteria.find((x) => x.id === cid);
      if (c) c.sortOrder = idx + 1;
    });
    this._save();
  }

  async resetUserPin(me, userId, newPin) {
    const u = this.snapshot.users.find((x) => x.id === userId);
    if (u) u.pinHash = await hashPin(newPin.trim());
    this._save();
  }

  async deleteParticipant(me, userId) {
    const beerIds = new Set(this.snapshot.beers.filter((b) => b.ownerId === userId).map((b) => b.id));
    this.snapshot.users = this.snapshot.users.filter((u) => u.id !== userId);
    this.snapshot.beers = this.snapshot.beers.filter((b) => b.ownerId !== userId);
    this.snapshot.votes = this.snapshot.votes.filter((v) => v.userId !== userId && !beerIds.has(v.beerId));
    if (beerIds.has(this.snapshot.event?.activeBeerId)) this.snapshot.event.activeBeerId = null;
    this._save();
  }

  async startTasting() {
    if (this.snapshot.beers.length < 1) throw new Error("Mindestens ein Bier anmelden.");
    this.snapshot.event.status = "live";
    this._save();
  }

  async reopenRegistration() {
    this.snapshot.event.status = "registration";
    this._save();
  }

  async drawNextBeer() {
    const res = pickNextBeer(this.snapshot.beers, this.snapshot.event.currentRound || 0);
    if (!res) throw new Error("Alle Biere wurden bereits ausgelost!");
    const beer = this.snapshot.beers.find((b) => b.id === res.beerId);
    const owner = this.snapshot.users.find((u) => u.id === res.ownerId);
    beer.roundNumber = res.roundNumber;
    beer.drawOrder = res.drawOrder;
    beer.drawnAt = nowIso();
    this.snapshot.event.status = "live";
    this.snapshot.event.activeBeerId = res.beerId;
    this.snapshot.event.currentRound = res.roundNumber;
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
    this.snapshot.event.status = "finished";
    this.snapshot.event.revealStage = 0;
    this._save();
  }

  async setRevealStage(_me, stage) {
    this.snapshot.event.revealStage = Number(stage);
    this._save();
  }

  async resetTasting() {
    this.snapshot.votes = [];
    for (const b of this.snapshot.beers) {
      b.roundNumber = null;
      b.drawOrder = null;
      b.drawnAt = null;
    }
    this.snapshot.event.status = "registration";
    this.snapshot.event.activeBeerId = null;
    this.snapshot.event.currentRound = 0;
    this.snapshot.event.revealStage = 0;
    this._save();
  }
}
