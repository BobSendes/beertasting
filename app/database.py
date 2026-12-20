from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator

DEFAULT_CRITERIA = [
    ("Optik", "Farbe, Schaumkrone & Klarheit", 1.0, 1),
    ("Geruch", "Aroma, Hopfen- & Malznoten", 1.0, 2),
    ("Geschmack", "Antrunk, Vollmundigkeit & Balance", 1.0, 3),
    ("Abgang", "Nachgeschmack & Süffigkeit", 1.0, 4),
    ("Gesamteindruck", "Dein persönliches Gesamturteil", 1.0, 5),
]


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def get_db_path() -> Path:
    env_path = os.environ.get("DB_PATH")
    if env_path:
        path = Path(env_path)
    else:
        path = Path(__file__).resolve().parent.parent / "data" / "biertasting.db"
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def get_connection(db_path: Path | None = None) -> sqlite3.Connection:
    path = db_path or get_db_path()
    conn = sqlite3.connect(str(path), check_same_thread=False, timeout=15.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    return conn


@contextmanager
def db_session(db_path: Path | None = None) -> Iterator[sqlite3.Connection]:
    conn = get_connection(db_path)
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db(db_path: Path | None = None) -> None:
    with db_session(db_path) as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS event (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                title TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                invite_code TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'registration',
                allow_self_rating INTEGER NOT NULL DEFAULT 0,
                active_beer_id INTEGER,
                current_round INTEGER NOT NULL DEFAULT 0,
                reveal_stage INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL COLLATE NOCASE UNIQUE,
                pin_hash TEXT NOT NULL,
                is_admin INTEGER NOT NULL DEFAULT 0,
                session_token TEXT UNIQUE,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS criteria (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                weight REAL NOT NULL DEFAULT 1.0,
                sort_order INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS beers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                brewery TEXT NOT NULL DEFAULT '',
                style TEXT NOT NULL DEFAULT '',
                abv TEXT NOT NULL DEFAULT '',
                notes TEXT NOT NULL DEFAULT '',
                round_number INTEGER,
                draw_order INTEGER,
                drawn_at TEXT,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS ratings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                beer_id INTEGER NOT NULL REFERENCES beers(id) ON DELETE CASCADE,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                criterion_id INTEGER NOT NULL REFERENCES criteria(id) ON DELETE CASCADE,
                stars INTEGER NOT NULL CHECK (stars >= 1 AND stars <= 5),
                updated_at TEXT NOT NULL,
                UNIQUE(beer_id, user_id, criterion_id)
            );

            CREATE TABLE IF NOT EXISTS beer_comments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                beer_id INTEGER NOT NULL REFERENCES beers(id) ON DELETE CASCADE,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                comment TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL,
                UNIQUE(beer_id, user_id)
            );
            """
        )


def hash_pin(pin: str) -> str:
    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return f"{salt}${digest.hex()}"


def verify_pin(pin: str, stored_hash: str) -> bool:
    try:
        salt, expected_hex = stored_hash.split("$", 1)
    except ValueError:
        return False
    digest = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return hmac.compare_digest(digest.hex(), expected_hex)


def generate_token() -> str:
    return secrets.token_urlsafe(32)


def generate_invite_code() -> str:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    return "".join(secrets.choice(alphabet) for _ in range(6))


def seed_default_criteria(conn: sqlite3.Connection) -> None:
    count = conn.execute("SELECT COUNT(*) FROM criteria").fetchone()[0]
    if count == 0:
        conn.executemany(
            "INSERT INTO criteria (name, description, weight, sort_order) VALUES (?, ?, ?, ?)",
            DEFAULT_CRITERIA,
        )
