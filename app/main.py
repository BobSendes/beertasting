from __future__ import annotations

import asyncio
import csv
import io
import json
import sqlite3
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import qrcode
import qrcode.image.svg
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.database import (
    db_session,
    generate_invite_code,
    generate_token,
    hash_pin,
    init_db,
    seed_default_criteria,
    utc_now,
    verify_pin,
)
from app.draw import BeerCandidate, pick_next_beer
from app.scoring import compute_results

STATIC_DIR = Path(__file__).resolve().parent / "static"


class EventBroadcaster:
    """In-memory Server-Sent Events pub/sub hub."""

    def __init__(self) -> None:
        self._subscribers: set[asyncio.Queue[dict[str, Any]]] = set()

    def subscribe(self) -> asyncio.Queue[dict[str, Any]]:
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=32)
        self._subscribers.add(queue)
        return queue

    def unsubscribe(self, queue: asyncio.Queue[dict[str, Any]]) -> None:
        self._subscribers.discard(queue)

    async def publish(self, event_type: str, payload: dict[str, Any] | None = None) -> None:
        message = {"type": event_type, "payload": payload or {}, "ts": utc_now()}
        stale: list[asyncio.Queue[dict[str, Any]]] = []
        for q in list(self._subscribers):
            try:
                q.put_nowait(message)
            except asyncio.QueueFull:
                stale.append(q)
        for q in stale:
            self._subscribers.discard(q)


broadcaster = EventBroadcaster()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    yield


app = FastAPI(title="HopfenRunde – Biertasting App", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


# ---------------------------------------------------------------------------
# Pydantic schemas
# ---------------------------------------------------------------------------


class SetupPayload(BaseModel):
    title: str = Field(..., min_length=2, max_length=100)
    description: str = Field(default="", max_length=500)
    admin_name: str = Field(..., min_length=2, max_length=40)
    admin_pin: str = Field(..., min_length=4, max_length=32)
    allow_self_rating: bool = False


class RegisterPayload(BaseModel):
    name: str = Field(..., min_length=2, max_length=40)
    pin: str = Field(..., min_length=4, max_length=32)
    invite_code: str = Field(..., min_length=2, max_length=20)


class LoginPayload(BaseModel):
    name: str = Field(..., min_length=1, max_length=40)
    pin: str = Field(..., min_length=1, max_length=32)


class BeerPayload(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    brewery: str = Field(default="", max_length=100)
    style: str = Field(default="", max_length=60)
    abv: str = Field(default="", max_length=20)
    notes: str = Field(default="", max_length=300)
    owner_id: int | None = None


class VotePayload(BaseModel):
    ratings: dict[int, int]
    comment: str = Field(default="", max_length=500)


class EventUpdatePayload(BaseModel):
    title: str | None = Field(default=None, min_length=2, max_length=100)
    description: str | None = Field(default=None, max_length=500)
    allow_self_rating: bool | None = None
    regenerate_invite: bool = False


class CriterionCreatePayload(BaseModel):
    name: str = Field(..., min_length=1, max_length=60)
    description: str = Field(default="", max_length=200)
    weight: float = Field(default=1.0, ge=0.25, le=5.0)


class CriterionUpdatePayload(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=60)
    description: str | None = Field(default=None, max_length=200)
    weight: float | None = Field(default=None, ge=0.25, le=5.0)


class ReorderPayload(BaseModel):
    ids: list[int]


class ResetPinPayload(BaseModel):
    new_pin: str = Field(..., min_length=4, max_length=32)


class RevealPayload(BaseModel):
    stage: int = Field(..., ge=0, le=4)


# ---------------------------------------------------------------------------
# Auth helpers
# ---------------------------------------------------------------------------


def _extract_token(request: Request, x_session_token: str | None) -> str | None:
    if x_session_token:
        return x_session_token.strip()
    return request.cookies.get("session_token")


def get_optional_user(
    request: Request,
    x_session_token: str | None = Header(default=None, alias="X-Session-Token"),
) -> dict[str, Any] | None:
    token = _extract_token(request, x_session_token)
    if not token:
        return None
    with db_session() as conn:
        row = conn.execute(
            "SELECT id, name, is_admin, created_at FROM users WHERE session_token = ?",
            (token,),
        ).fetchone()
        return dict(row) if row else None


def require_user(user: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    if not user:
        raise HTTPException(status_code=401, detail="Bitte melde dich zuerst an.")
    return user


def require_admin(user: dict[str, Any] = Depends(require_user)) -> dict[str, Any]:
    if not user["is_admin"]:
        raise HTTPException(status_code=403, detail="Nur der Admin darf diese Aktion ausführen.")
    return user


def _set_session_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        key="session_token",
        value=token,
        httponly=True,
        samesite="lax",
        max_age=60 * 60 * 24 * 60,  # 60 days so guests stay signed in before tasting
        path="/",
    )


def _get_public_base_url(request: Request) -> str:
    proto = request.headers.get("x-forwarded-proto") or request.url.scheme
    host = request.headers.get("x-forwarded-host") or request.headers.get("host") or request.url.netloc
    return f"{proto}://{host}".rstrip("/")


# ---------------------------------------------------------------------------
# State builder
# ---------------------------------------------------------------------------


def _build_state(conn: sqlite3.Connection, me: dict[str, Any] | None) -> dict[str, Any]:
    event_row = conn.execute("SELECT * FROM event WHERE id = 1").fetchone()
    if not event_row:
        return {
            "initialized": False,
            "event": None,
            "me": None,
            "participants": [],
            "criteria": [],
            "beers": [],
            "my_votes": {},
            "active_beer": None,
            "draw_summary": None,
            "results": None,
        }

    event = dict(event_row)
    event["allow_self_rating"] = bool(event["allow_self_rating"])

    users_rows = conn.execute(
        "SELECT id, name, is_admin, created_at FROM users ORDER BY is_admin DESC, created_at ASC"
    ).fetchall()
    users = [dict(r) for r in users_rows]
    users_by_id = {u["id"]: u for u in users}

    criteria_rows = conn.execute(
        "SELECT id, name, description, weight, sort_order FROM criteria ORDER BY sort_order ASC, id ASC"
    ).fetchall()
    criteria = [dict(r) for r in criteria_rows]

    beers_rows = conn.execute(
        """
        SELECT id, owner_id, name, brewery, style, abv, notes,
               round_number, draw_order, drawn_at, created_at
        FROM beers
        ORDER BY
            CASE WHEN draw_order IS NULL THEN 1 ELSE 0 END ASC,
            draw_order ASC,
            created_at ASC
        """
    ).fetchall()
    beers_raw = [dict(r) for r in beers_rows]

    ratings_rows = conn.execute(
        "SELECT beer_id, user_id, criterion_id, stars FROM ratings"
    ).fetchall()
    ratings_raw = [dict(r) for r in ratings_rows]

    comments_rows = conn.execute(
        "SELECT beer_id, user_id, comment FROM beer_comments"
    ).fetchall()
    comments_raw = [dict(r) for r in comments_rows]

    # Map voters per beer
    voters_by_beer: dict[int, set[int]] = {}
    for r in ratings_raw:
        voters_by_beer.setdefault(r["beer_id"], set()).add(r["user_id"])

    # Enrich beers
    total_users = len(users)
    beers_out: list[dict[str, Any]] = []
    beers_by_owner: dict[int, list[dict[str, Any]]] = {}
    for b in beers_raw:
        owner_id = b["owner_id"]
        owner_name = users_by_id.get(owner_id, {}).get("name", "Unbekannt")
        raw_voters = voters_by_beer.get(b["id"], set())
        valid_voters = {
            uid for uid in raw_voters if event["allow_self_rating"] or uid != owner_id
        }
        eligible_voters = total_users if event["allow_self_rating"] else max(total_users - 1, 0)
        enriched = {
            **b,
            "owner_name": owner_name,
            "voter_count": len(valid_voters),
            "eligible_voter_count": eligible_voters,
            "user_voted": bool(me and me["id"] in valid_voters),
            "voter_ids": sorted(valid_voters),
        }
        beers_out.append(enriched)
        beers_by_owner.setdefault(owner_id, []).append(enriched)

    active_beer_id = event["active_beer_id"]
    active_beer = next((b for b in beers_out if b["id"] == active_beer_id), None)

    # Enrich participants
    participants_out = []
    for u in users:
        own_beers = beers_by_owner.get(u["id"], [])
        undrawn_count = sum(1 for b in own_beers if b["draw_order"] is None)
        voted_active = False
        can_vote_active = False
        if active_beer:
            can_vote_active = event["allow_self_rating"] or active_beer["owner_id"] != u["id"]
            voted_active = u["id"] in active_beer["voter_ids"]
        participants_out.append(
            {
                "id": u["id"],
                "name": u["name"],
                "is_admin": bool(u["is_admin"]),
                "beer_count": len(own_beers),
                "undrawn_count": undrawn_count,
                "voted_active_beer": voted_active,
                "can_vote_active_beer": can_vote_active,
            }
        )

    # Build my_votes for logged-in user
    my_votes: dict[int, dict[str, Any]] = {}
    if me:
        for r in ratings_raw:
            if r["user_id"] == me["id"]:
                entry = my_votes.setdefault(r["beer_id"], {"ratings": {}, "comment": ""})
                entry["ratings"][r["criterion_id"]] = r["stars"]
        for cm in comments_raw:
            if cm["user_id"] == me["id"]:
                entry = my_votes.setdefault(cm["beer_id"], {"ratings": {}, "comment": ""})
                entry["comment"] = cm["comment"]

    # Draw summary
    drawn_beers = [b for b in beers_out if b["draw_order"] is not None]
    undrawn_beers = [b for b in beers_out if b["draw_order"] is None]
    max_beers_per_person = max((len(lst) for lst in beers_by_owner.values()), default=0)

    current_round = event["current_round"]
    if current_round > 0:
        drawn_in_round = {b["owner_id"] for b in drawn_beers if b["round_number"] == current_round}
        undrawn_owners = {b["owner_id"] for b in undrawn_beers}
        remaining_in_round = len(undrawn_owners - drawn_in_round)
    else:
        remaining_in_round = len({b["owner_id"] for b in undrawn_beers})

    # Check if beer counts are unequal among participants who brought at least 1 beer
    nonzero_counts = [len(lst) for lst in beers_by_owner.values() if len(lst) > 0]
    unequal_counts = len(set(nonzero_counts)) > 1 if nonzero_counts else False

    draw_summary = {
        "total_beers": len(beers_out),
        "drawn_count": len(drawn_beers),
        "remaining_count": len(undrawn_beers),
        "current_round": current_round,
        "total_rounds_estimate": max_beers_per_person,
        "remaining_in_current_round": remaining_in_round,
        "unequal_beer_counts": unequal_counts,
    }

    # Results & Podium gating
    results_out: dict[str, Any] | None = None
    if event["status"] == "finished":
        full_results = compute_results(
            beers=beers_raw,
            criteria=criteria,
            ratings=ratings_raw,
            comments=comments_raw,
            users_by_id=users_by_id,
            allow_self_rating=event["allow_self_rating"],
        )
        stage = int(event["reveal_stage"])
        is_admin = bool(me and me["is_admin"])

        podium = full_results["podium"]
        # Stage 0: nothing revealed yet
        # Stage 1: 3rd place revealed (index 2 if len >= 3)
        # Stage 2: 3rd & 2nd revealed
        # Stage 3: Top 3 revealed (1st, 2nd, 3rd)
        # Stage 4: Full leaderboard + details revealed
        visible_podium: dict[str, Any] = {
            "third": podium[2] if (stage >= 1 and len(podium) >= 3) else None,
            "second": podium[1] if (stage >= 2 and len(podium) >= 2) else None,
            "first": podium[0] if (stage >= 3 and len(podium) >= 1) else None,
            "podium_count": len(podium),
        }

        results_out = {
            "reveal_stage": stage,
            "visible_podium": visible_podium,
            "leaderboard": full_results["leaderboard"] if (stage >= 4 or is_admin) else [],
            "category_winners": full_results["category_winners"] if (stage >= 4 or is_admin) else [],
            "scouts": full_results["scouts"] if (stage >= 4 or is_admin) else [],
            "total_rated_beers": full_results["total_rated_beers"],
            "admin_full_podium": podium if is_admin else None,
        }

    # Hide voter_ids from non-admin active_beer if desired, or keep clean
    if active_beer and not (me and me["is_admin"]):
        active_beer = {k: v for k, v in active_beer.items() if k != "voter_ids"}

    safe_beers = [{k: v for k, v in b.items() if k != "voter_ids"} for b in beers_out]

    return {
        "initialized": True,
        "event": event,
        "me": {
            "id": me["id"],
            "name": me["name"],
            "is_admin": bool(me["is_admin"]),
        }
        if me
        else None,
        "participants": participants_out,
        "criteria": criteria,
        "beers": safe_beers,
        "my_votes": my_votes,
        "active_beer": active_beer,
        "draw_summary": draw_summary,
        "results": results_out,
    }


# ---------------------------------------------------------------------------
# Routes: Frontend & Health
# ---------------------------------------------------------------------------


@app.get("/", include_in_schema=False)
async def serve_index() -> FileResponse:
    return FileResponse(str(STATIC_DIR / "index.html"))


@app.get("/api/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/state")
async def get_state(me: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    with db_session() as conn:
        return _build_state(conn, me)


@app.get("/api/stream")
async def stream_updates(request: Request) -> StreamingResponse:
    queue = broadcaster.subscribe()

    async def event_generator():
        try:
            yield f"data: {json.dumps({'type': 'connected'})}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    msg = await asyncio.wait_for(queue.get(), timeout=20.0)
                    yield f"data: {json.dumps(msg)}\n\n"
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        finally:
            broadcaster.unsubscribe(queue)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.get("/api/qr")
async def get_invite_qr(request: Request) -> Response:
    with db_session() as conn:
        row = conn.execute("SELECT invite_code FROM event WHERE id = 1").fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Noch kein Tasting eingerichtet.")
        invite_code = row["invite_code"]

    base_url = _get_public_base_url(request)
    join_url = f"{base_url}/?join={invite_code}"

    img = qrcode.make(
        join_url,
        image_factory=qrcode.image.svg.SvgPathImage,
        box_size=10,
        border=2,
    )
    buf = io.BytesIO()
    img.save(buf)
    return Response(content=buf.getvalue(), media_type="image/svg+xml")


# ---------------------------------------------------------------------------
# Routes: Setup & Auth
# ---------------------------------------------------------------------------


@app.post("/api/setup")
async def setup_event(payload: SetupPayload, response: Response) -> dict[str, Any]:
    title = payload.title.strip()
    admin_name = payload.admin_name.strip()
    admin_pin = payload.admin_pin.strip()

    if len(admin_name) < 2:
        raise HTTPException(status_code=400, detail="Admin-Name muss mindestens 2 Zeichen lang sein.")
    if len(admin_pin) < 4:
        raise HTTPException(status_code=400, detail="Die PIN muss mindestens 4 Zeichen lang sein.")

    now = utc_now()
    invite_code = generate_invite_code()
    token = generate_token()

    with db_session() as conn:
        existing = conn.execute("SELECT id FROM event WHERE id = 1").fetchone()
        if existing:
            raise HTTPException(status_code=409, detail="Das Tasting wurde bereits eingerichtet.")

        conn.execute(
            """
            INSERT INTO event (
                id, title, description, invite_code, status,
                allow_self_rating, active_beer_id, current_round, reveal_stage, created_at
            ) VALUES (1, ?, ?, ?, 'registration', ?, NULL, 0, 0, ?)
            """,
            (title, payload.description.strip(), invite_code, int(payload.allow_self_rating), now),
        )
        seed_default_criteria(conn)
        cur = conn.execute(
            """
            INSERT INTO users (name, pin_hash, is_admin, session_token, created_at)
            VALUES (?, ?, 1, ?, ?)
            """,
            (admin_name, hash_pin(admin_pin), token, now),
        )
        user_id = cur.lastrowid

    _set_session_cookie(response, token)
    await broadcaster.publish("setup")
    return {
        "session_token": token,
        "user": {"id": user_id, "name": admin_name, "is_admin": True},
        "invite_code": invite_code,
    }


@app.post("/api/auth/register")
async def register_participant(payload: RegisterPayload, response: Response) -> dict[str, Any]:
    name = payload.name.strip()
    pin = payload.pin.strip()
    code = payload.invite_code.strip().upper()

    if len(name) < 2:
        raise HTTPException(status_code=400, detail="Bitte gib einen Namen mit mind. 2 Zeichen ein.")
    if len(pin) < 4:
        raise HTTPException(status_code=400, detail="Bitte wähle eine PIN mit mind. 4 Zeichen.")

    token = generate_token()
    now = utc_now()

    with db_session() as conn:
        event = conn.execute("SELECT invite_code, status FROM event WHERE id = 1").fetchone()
        if not event:
            raise HTTPException(status_code=404, detail="Noch kein Tasting eingerichtet.")
        if code != event["invite_code"].upper():
            raise HTTPException(status_code=403, detail="Der Einladungs-Code stimmt nicht.")

        existing = conn.execute("SELECT id FROM users WHERE name = ?", (name,)).fetchone()
        if existing:
            raise HTTPException(
                status_code=409,
                detail="Dieser Name ist bereits vergeben. Nutze 'Einloggen', falls du das bist.",
            )

        cur = conn.execute(
            """
            INSERT INTO users (name, pin_hash, is_admin, session_token, created_at)
            VALUES (?, ?, 0, ?, ?)
            """,
            (name, hash_pin(pin), token, now),
        )
        user_id = cur.lastrowid

    _set_session_cookie(response, token)
    await broadcaster.publish("participant_joined", {"name": name})
    return {
        "session_token": token,
        "user": {"id": user_id, "name": name, "is_admin": False},
    }


@app.post("/api/auth/login")
async def login(payload: LoginPayload, response: Response) -> dict[str, Any]:
    name = payload.name.strip()
    pin = payload.pin.strip()

    with db_session() as conn:
        row = conn.execute(
            "SELECT id, name, pin_hash, is_admin, session_token FROM users WHERE name = ?",
            (name,),
        ).fetchone()
        if not row or not verify_pin(pin, row["pin_hash"]):
            raise HTTPException(status_code=401, detail="Name oder PIN ist falsch.")

        token = row["session_token"] or generate_token()
        if not row["session_token"]:
            conn.execute("UPDATE users SET session_token = ? WHERE id = ?", (token, row["id"]))

        user_out = {"id": row["id"], "name": row["name"], "is_admin": bool(row["is_admin"])}

    _set_session_cookie(response, token)
    return {"session_token": token, "user": user_out}


@app.post("/api/auth/logout")
async def logout(response: Response) -> dict[str, bool]:
    response.delete_cookie("session_token", path="/")
    return {"ok": True}


# ---------------------------------------------------------------------------
# Routes: Beers
# ---------------------------------------------------------------------------


@app.post("/api/beers")
async def create_beer(
    payload: BeerPayload,
    me: dict[str, Any] = Depends(require_user),
) -> dict[str, Any]:
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Bitte gib einen Biernamen an.")

    with db_session() as conn:
        event = conn.execute("SELECT status FROM event WHERE id = 1").fetchone()
        if not event:
            raise HTTPException(status_code=404, detail="Tasting nicht gefunden.")
        if event["status"] == "finished":
            raise HTTPException(status_code=400, detail="Das Tasting ist bereits beendet.")
        if event["status"] != "registration" and not me["is_admin"]:
            raise HTTPException(
                status_code=403,
                detail="Das Tasting läuft bereits. Bitte den Admin, noch ein Bier nachzutragen.",
            )

        owner_id = me["id"]
        if payload.owner_id is not None and me["is_admin"]:
            target = conn.execute("SELECT id FROM users WHERE id = ?", (payload.owner_id,)).fetchone()
            if not target:
                raise HTTPException(status_code=404, detail="Teilnehmer nicht gefunden.")
            owner_id = payload.owner_id

        cur = conn.execute(
            """
            INSERT INTO beers (owner_id, name, brewery, style, abv, notes, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                owner_id,
                name,
                payload.brewery.strip(),
                payload.style.strip(),
                payload.abv.strip(),
                payload.notes.strip(),
                utc_now(),
            ),
        )
        beer_id = cur.lastrowid

    await broadcaster.publish("beer_added", {"beer_id": beer_id})
    return {"id": beer_id}


@app.put("/api/beers/{beer_id}")
async def update_beer(
    beer_id: int,
    payload: BeerPayload,
    me: dict[str, Any] = Depends(require_user),
) -> dict[str, bool]:
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Bitte gib einen Biernamen an.")

    with db_session() as conn:
        event = conn.execute("SELECT status FROM event WHERE id = 1").fetchone()
        beer = conn.execute("SELECT * FROM beers WHERE id = ?", (beer_id,)).fetchone()
        if not beer:
            raise HTTPException(status_code=404, detail="Bier nicht gefunden.")

        if not me["is_admin"]:
            if beer["owner_id"] != me["id"]:
                raise HTTPException(status_code=403, detail="Du kannst nur deine eigenen Biere bearbeiten.")
            if event["status"] != "registration":
                raise HTTPException(
                    status_code=403,
                    detail="Nach dem Start kann nur noch der Admin Biere ändern.",
                )

        new_owner_id = beer["owner_id"]
        if me["is_admin"] and payload.owner_id is not None and beer["draw_order"] is None:
            target = conn.execute("SELECT id FROM users WHERE id = ?", (payload.owner_id,)).fetchone()
            if not target:
                raise HTTPException(status_code=404, detail="Teilnehmer nicht gefunden.")
            new_owner_id = payload.owner_id

        conn.execute(
            """
            UPDATE beers
            SET owner_id = ?, name = ?, brewery = ?, style = ?, abv = ?, notes = ?
            WHERE id = ?
            """,
            (
                new_owner_id,
                name,
                payload.brewery.strip(),
                payload.style.strip(),
                payload.abv.strip(),
                payload.notes.strip(),
                beer_id,
            ),
        )

    await broadcaster.publish("beer_updated", {"beer_id": beer_id})
    return {"ok": True}


@app.delete("/api/beers/{beer_id}")
async def delete_beer(
    beer_id: int,
    me: dict[str, Any] = Depends(require_user),
) -> dict[str, bool]:
    with db_session() as conn:
        event = conn.execute("SELECT status, active_beer_id FROM event WHERE id = 1").fetchone()
        beer = conn.execute("SELECT * FROM beers WHERE id = ?", (beer_id,)).fetchone()
        if not beer:
            raise HTTPException(status_code=404, detail="Bier nicht gefunden.")

        if not me["is_admin"]:
            if beer["owner_id"] != me["id"]:
                raise HTTPException(status_code=403, detail="Du kannst nur deine eigenen Biere löschen.")
            if event["status"] != "registration" or beer["draw_order"] is not None:
                raise HTTPException(status_code=403, detail="Dieses Bier kann nicht mehr gelöscht werden.")

        if event["active_beer_id"] == beer_id:
            conn.execute("UPDATE event SET active_beer_id = NULL WHERE id = 1")

        conn.execute("DELETE FROM beers WHERE id = ?", (beer_id,))

    await broadcaster.publish("beer_deleted", {"beer_id": beer_id})
    return {"ok": True}


# ---------------------------------------------------------------------------
# Routes: Voting
# ---------------------------------------------------------------------------


@app.post("/api/beers/{beer_id}/vote")
async def submit_vote(
    beer_id: int,
    payload: VotePayload,
    me: dict[str, Any] = Depends(require_user),
) -> dict[str, bool]:
    with db_session() as conn:
        event = conn.execute("SELECT status, allow_self_rating FROM event WHERE id = 1").fetchone()
        if not event:
            raise HTTPException(status_code=404, detail="Tasting nicht gefunden.")
        if event["status"] != "live":
            raise HTTPException(status_code=400, detail="Bewertungen sind nur während des Live-Tastings möglich.")

        beer = conn.execute("SELECT id, owner_id, draw_order FROM beers WHERE id = ?", (beer_id,)).fetchone()
        if not beer:
            raise HTTPException(status_code=404, detail="Bier nicht gefunden.")
        if beer["draw_order"] is None:
            raise HTTPException(status_code=400, detail="Dieses Bier wurde noch nicht ausgelost.")
        if not event["allow_self_rating"] and beer["owner_id"] == me["id"]:
            raise HTTPException(status_code=403, detail="Du kannst dein eigenes Bier nicht bewerten.")

        criteria_rows = conn.execute("SELECT id FROM criteria").fetchall()
        valid_criteria_ids = {r["id"] for r in criteria_rows}
        if not valid_criteria_ids:
            raise HTTPException(status_code=400, detail="Es sind keine Bewertungsfaktoren definiert.")

        # Validate every configured criterion has a 1..5 integer rating
        for cid in valid_criteria_ids:
            if cid not in payload.ratings:
                raise HTTPException(status_code=400, detail="Bitte bewerte alle Faktoren mit 1 bis 5 Sternen.")
            stars = payload.ratings[cid]
            if not isinstance(stars, int) or stars < 1 or stars > 5:
                raise HTTPException(status_code=400, detail="Sterne müssen zwischen 1 und 5 liegen.")

        now = utc_now()
        for cid in valid_criteria_ids:
            stars = payload.ratings[cid]
            conn.execute(
                """
                INSERT INTO ratings (beer_id, user_id, criterion_id, stars, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(beer_id, user_id, criterion_id)
                DO UPDATE SET stars = excluded.stars, updated_at = excluded.updated_at
                """,
                (beer_id, me["id"], cid, stars, now),
            )

        comment = payload.comment.strip()
        if comment:
            conn.execute(
                """
                INSERT INTO beer_comments (beer_id, user_id, comment, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(beer_id, user_id)
                DO UPDATE SET comment = excluded.comment, updated_at = excluded.updated_at
                """,
                (beer_id, me["id"], comment, now),
            )
        else:
            conn.execute(
                "DELETE FROM beer_comments WHERE beer_id = ? AND user_id = ?",
                (beer_id, me["id"]),
            )

    await broadcaster.publish("vote_submitted", {"beer_id": beer_id, "user_id": me["id"]})
    return {"ok": True}


# ---------------------------------------------------------------------------
# Routes: Admin
# ---------------------------------------------------------------------------


@app.put("/api/admin/event")
async def admin_update_event(
    payload: EventUpdatePayload,
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    with db_session() as conn:
        event = conn.execute("SELECT * FROM event WHERE id = 1").fetchone()
        if not event:
            raise HTTPException(status_code=404, detail="Tasting nicht gefunden.")

        new_title = payload.title.strip() if payload.title is not None else event["title"]
        new_desc = payload.description.strip() if payload.description is not None else event["description"]
        new_self = (
            int(payload.allow_self_rating)
            if payload.allow_self_rating is not None
            else event["allow_self_rating"]
        )
        new_code = generate_invite_code() if payload.regenerate_invite else event["invite_code"]

        conn.execute(
            """
            UPDATE event
            SET title = ?, description = ?, allow_self_rating = ?, invite_code = ?
            WHERE id = 1
            """,
            (new_title, new_desc, new_self, new_code),
        )

    await broadcaster.publish("event_updated")
    return {"ok": True, "invite_code": new_code}


@app.post("/api/admin/criteria")
async def admin_add_criterion(
    payload: CriterionCreatePayload,
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    with db_session() as conn:
        max_order = conn.execute("SELECT COALESCE(MAX(sort_order), 0) FROM criteria").fetchone()[0]
        cur = conn.execute(
            "INSERT INTO criteria (name, description, weight, sort_order) VALUES (?, ?, ?, ?)",
            (payload.name.strip(), payload.description.strip(), payload.weight, max_order + 1),
        )
        cid = cur.lastrowid

    await broadcaster.publish("criteria_updated")
    return {"id": cid}


@app.put("/api/admin/criteria/{criterion_id}")
async def admin_update_criterion(
    criterion_id: int,
    payload: CriterionUpdatePayload,
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    with db_session() as conn:
        row = conn.execute("SELECT * FROM criteria WHERE id = ?", (criterion_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Faktor nicht gefunden.")

        name = payload.name.strip() if payload.name is not None else row["name"]
        desc = payload.description.strip() if payload.description is not None else row["description"]
        weight = payload.weight if payload.weight is not None else row["weight"]

        conn.execute(
            "UPDATE criteria SET name = ?, description = ?, weight = ? WHERE id = ?",
            (name, desc, weight, criterion_id),
        )

    await broadcaster.publish("criteria_updated")
    return {"ok": True}


@app.delete("/api/admin/criteria/{criterion_id}")
async def admin_delete_criterion(
    criterion_id: int,
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    with db_session() as conn:
        count = conn.execute("SELECT COUNT(*) FROM criteria").fetchone()[0]
        if count <= 1:
            raise HTTPException(status_code=400, detail="Mindestens ein Bewertungsfaktor muss bleiben.")
        conn.execute("DELETE FROM criteria WHERE id = ?", (criterion_id,))

    await broadcaster.publish("criteria_updated")
    return {"ok": True}


@app.post("/api/admin/criteria/reorder")
async def admin_reorder_criteria(
    payload: ReorderPayload,
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    with db_session() as conn:
        for idx, cid in enumerate(payload.ids, start=1):
            conn.execute("UPDATE criteria SET sort_order = ? WHERE id = ?", (idx, cid))

    await broadcaster.publish("criteria_updated")
    return {"ok": True}


@app.post("/api/admin/participants/{user_id}/reset-pin")
async def admin_reset_pin(
    user_id: int,
    payload: ResetPinPayload,
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    with db_session() as conn:
        target = conn.execute("SELECT id FROM users WHERE id = ?", (user_id,)).fetchone()
        if not target:
            raise HTTPException(status_code=404, detail="Teilnehmer nicht gefunden.")
        conn.execute(
            "UPDATE users SET pin_hash = ? WHERE id = ?",
            (hash_pin(payload.new_pin.strip()), user_id),
        )
    return {"ok": True}


@app.delete("/api/admin/participants/{user_id}")
async def admin_delete_participant(
    user_id: int,
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    with db_session() as conn:
        target = conn.execute("SELECT id, is_admin FROM users WHERE id = ?", (user_id,)).fetchone()
        if not target:
            raise HTTPException(status_code=404, detail="Teilnehmer nicht gefunden.")
        if target["is_admin"]:
            raise HTTPException(status_code=400, detail="Der Admin kann nicht gelöscht werden.")

        # Clear active_beer_id if it belongs to this user
        conn.execute(
            """
            UPDATE event SET active_beer_id = NULL
            WHERE id = 1 AND active_beer_id IN (SELECT id FROM beers WHERE owner_id = ?)
            """,
            (user_id,),
        )
        conn.execute("DELETE FROM users WHERE id = ?", (user_id,))

    await broadcaster.publish("participant_removed")
    return {"ok": True}


@app.post("/api/admin/start")
async def admin_start_tasting(_admin: dict[str, Any] = Depends(require_admin)) -> dict[str, bool]:
    with db_session() as conn:
        beer_count = conn.execute("SELECT COUNT(*) FROM beers").fetchone()[0]
        if beer_count < 1:
            raise HTTPException(status_code=400, detail="Es muss mindestens ein Bier angemeldet sein.")
        crit_count = conn.execute("SELECT COUNT(*) FROM criteria").fetchone()[0]
        if crit_count < 1:
            raise HTTPException(status_code=400, detail="Es muss mindestens ein Bewertungsfaktor existieren.")
        conn.execute("UPDATE event SET status = 'live' WHERE id = 1")

    await broadcaster.publish("status_changed", {"status": "live"})
    return {"ok": True}


@app.post("/api/admin/draw-next")
async def admin_draw_next(_admin: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    with db_session() as conn:
        event = conn.execute("SELECT status, current_round FROM event WHERE id = 1").fetchone()
        if not event:
            raise HTTPException(status_code=404, detail="Tasting nicht gefunden.")
        if event["status"] == "finished":
            raise HTTPException(status_code=400, detail="Das Tasting ist bereits beendet.")

        rows = conn.execute(
            "SELECT id, owner_id, round_number, draw_order FROM beers"
        ).fetchall()
        candidates = [
            BeerCandidate(
                beer_id=r["id"],
                owner_id=r["owner_id"],
                round_number=r["round_number"],
                draw_order=r["draw_order"],
            )
            for r in rows
        ]

        result = pick_next_beer(candidates, current_round=event["current_round"])
        if result is None:
            raise HTTPException(status_code=400, detail="Alle angemeldeten Biere wurden bereits ausgelost!")

        now = utc_now()
        conn.execute(
            """
            UPDATE beers
            SET round_number = ?, draw_order = ?, drawn_at = ?
            WHERE id = ?
            """,
            (result.round_number, result.draw_order, now, result.beer_id),
        )
        conn.execute(
            """
            UPDATE event
            SET status = 'live', active_beer_id = ?, current_round = ?
            WHERE id = 1
            """,
            (result.beer_id, result.round_number),
        )

        drawn_beer = conn.execute(
            """
            SELECT b.id, b.name, b.brewery, b.style, b.round_number, b.draw_order, u.name AS owner_name
            FROM beers b JOIN users u ON u.id = b.owner_id
            WHERE b.id = ?
            """,
            (result.beer_id,),
        ).fetchone()
        beer_dict = dict(drawn_beer)

    await broadcaster.publish("beer_drawn", beer_dict)
    return {"drawn_beer": beer_dict}


@app.post("/api/admin/active-beer/{beer_id}")
async def admin_set_active_beer(
    beer_id: int,
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    with db_session() as conn:
        beer = conn.execute("SELECT id, draw_order FROM beers WHERE id = ?", (beer_id,)).fetchone()
        if not beer or beer["draw_order"] is None:
            raise HTTPException(status_code=400, detail="Nur bereits ausgeloste Biere können ausgewählt werden.")
        conn.execute("UPDATE event SET active_beer_id = ?, status = 'live' WHERE id = 1", (beer_id,))

    await broadcaster.publish("active_beer_changed", {"beer_id": beer_id})
    return {"ok": True}


@app.post("/api/admin/reopen-registration")
async def admin_reopen_registration(
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    with db_session() as conn:
        conn.execute("UPDATE event SET status = 'registration' WHERE id = 1")

    await broadcaster.publish("status_changed", {"status": "registration"})
    return {"ok": True}


@app.post("/api/admin/finish")
async def admin_finish_tasting(
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    with db_session() as conn:
        conn.execute("UPDATE event SET status = 'finished', reveal_stage = 0 WHERE id = 1")

    await broadcaster.publish("status_changed", {"status": "finished", "reveal_stage": 0})
    return {"ok": True}


@app.post("/api/admin/reveal")
async def admin_set_reveal(
    payload: RevealPayload,
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    with db_session() as conn:
        event = conn.execute("SELECT status FROM event WHERE id = 1").fetchone()
        if not event or event["status"] != "finished":
            raise HTTPException(status_code=400, detail="Beende zuerst das Tasting, um die Siegerehrung zu starten.")
        conn.execute("UPDATE event SET reveal_stage = ? WHERE id = 1", (payload.stage,))

    await broadcaster.publish("reveal_changed", {"stage": payload.stage})
    return {"ok": True, "stage": payload.stage}


@app.post("/api/admin/reset-tasting")
async def admin_reset_tasting(
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    """Clear draw order and votes so the host can do a clean dry run before the real evening."""
    with db_session() as conn:
        conn.execute("DELETE FROM ratings")
        conn.execute("DELETE FROM beer_comments")
        conn.execute("UPDATE beers SET round_number = NULL, draw_order = NULL, drawn_at = NULL")
        conn.execute(
            """
            UPDATE event
            SET status = 'registration', active_beer_id = NULL, current_round = 0, reveal_stage = 0
            WHERE id = 1
            """
        )

    await broadcaster.publish("tasting_reset")
    return {"ok": True}


@app.get("/api/admin/export")
async def admin_export_results(
    format: str = Query(default="json", pattern="^(json|csv)$"),
    _admin: dict[str, Any] = Depends(require_admin),
):
    with db_session() as conn:
        event = dict(conn.execute("SELECT * FROM event WHERE id = 1").fetchone())
        users = {
            r["id"]: dict(r)
            for r in conn.execute("SELECT id, name, is_admin FROM users").fetchall()
        }
        criteria = [
            dict(r)
            for r in conn.execute(
                "SELECT id, name, description, weight, sort_order FROM criteria ORDER BY sort_order ASC, id ASC"
            ).fetchall()
        ]
        beers = [dict(r) for r in conn.execute("SELECT * FROM beers").fetchall()]
        ratings = [dict(r) for r in conn.execute("SELECT * FROM ratings").fetchall()]
        comments = [dict(r) for r in conn.execute("SELECT * FROM beer_comments").fetchall()]

    results = compute_results(
        beers=beers,
        criteria=criteria,
        ratings=ratings,
        comments=comments,
        users_by_id=users,
        allow_self_rating=bool(event["allow_self_rating"]),
    )

    if format == "csv":
        out = io.StringIO()
        writer = csv.writer(out, delimiter=";")
        header = ["Platz", "Bier", "Brauerei", "Stil", "Mitgebracht von", "Durchschnitt", "Stimmen"]
        header.extend([c["name"] for c in criteria])
        writer.writerow(header)
        for b in results["leaderboard"]:
            row = [
                b["rank"] if b["rank"] is not None else "-",
                b["name"],
                b["brewery"],
                b["style"],
                b["owner_name"],
                f"{b['average_score']:.2f}" if b["has_votes"] else "-",
                b["voter_count"],
            ]
            for cs in b["criteria_scores"]:
                row.append(f"{cs['average']:.2f}" if cs["average"] is not None else "-")
            writer.writerow(row)
        return PlainTextResponse(
            content=out.getvalue(),
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": 'attachment; filename="biertasting-ergebnisse.csv"'},
        )

    return JSONResponse(
        content={"event": event["title"], "exported_at": utc_now(), "results": results}
    )
