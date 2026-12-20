from __future__ import annotations

import random
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.database import init_db
from app.draw import BeerCandidate, pick_next_beer
from app.main import app


# ---------------------------------------------------------------------------
# Unit tests: Round-robin randomized draw engine
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("num_users,beers_per_user", [(2, 4), (3, 3), (5, 4)])
def test_round_robin_no_back_to_back_across_many_runs(num_users: int, beers_per_user: int) -> None:
    """Over 100 runs, verify round-by-round fairness and zero consecutive repeats."""
    seen_orders: set[tuple[int, ...]] = set()

    for seed in range(100):
        rng = random.Random(seed)
        beers: list[BeerCandidate] = []
        bid = 1
        for uid in range(1, num_users + 1):
            for _ in range(beers_per_user):
                beers.append(BeerCandidate(beer_id=bid, owner_id=uid, round_number=None, draw_order=None))
                bid += 1

        current_round = 0
        sequence: list[tuple[int, int, int]] = []  # (draw_order, round_number, owner_id)

        for step in range(num_users * beers_per_user):
            res = pick_next_beer(beers, current_round=current_round, rng=rng)
            assert res is not None
            assert res.draw_order == step + 1
            current_round = res.round_number
            sequence.append((res.draw_order, res.round_number, res.owner_id))

            # Update candidate list
            beers = [
                BeerCandidate(
                    beer_id=b.beer_id,
                    owner_id=b.owner_id,
                    round_number=res.round_number if b.beer_id == res.beer_id else b.round_number,
                    draw_order=res.draw_order if b.beer_id == res.beer_id else b.draw_order,
                )
                for b in beers
            ]

        # Should be exhausted now
        assert pick_next_beer(beers, current_round=current_round, rng=rng) is None

        # Verify no consecutive duplicate owners (including across round boundaries!)
        owners = [s[2] for s in sequence]
        for prev, curr in zip(owners, owners[1:]):
            assert prev != curr, f"Owner {curr} appeared twice in a row in {owners}"

        # Verify each round has each user exactly once
        for r in range(1, beers_per_user + 1):
            round_owners = [s[2] for s in sequence if s[1] == r]
            assert sorted(round_owners) == list(range(1, num_users + 1))

        seen_orders.add(tuple(b.beer_id for b in sorted(beers, key=lambda x: x.draw_order or 0)))

    # Order must actually be randomized across runs
    assert len(seen_orders) > 5


def test_unequal_beer_counts_handled_gracefully() -> None:
    rng = random.Random(42)
    # User 1 has 3 beers, User 2 has 2 beers, User 3 has 1 beer
    beers = [
        BeerCandidate(1, 1, None, None),
        BeerCandidate(2, 1, None, None),
        BeerCandidate(3, 1, None, None),
        BeerCandidate(4, 2, None, None),
        BeerCandidate(5, 2, None, None),
        BeerCandidate(6, 3, None, None),
    ]
    current_round = 0
    drawn_seq = []
    for _ in range(6):
        res = pick_next_beer(beers, current_round=current_round, rng=rng)
        assert res is not None
        current_round = res.round_number
        drawn_seq.append(res)
        beers = [
            BeerCandidate(
                b.beer_id,
                b.owner_id,
                res.round_number if b.beer_id == res.beer_id else b.round_number,
                res.draw_order if b.beer_id == res.beer_id else b.draw_order,
            )
            for b in beers
        ]

    # Round 1: all 3 users once
    assert sorted(r.owner_id for r in drawn_seq if r.round_number == 1) == [1, 2, 3]
    # Round 2: users 1 and 2 once, no back-to-back from end of Round 1
    r1_last = [r for r in drawn_seq if r.round_number == 1][-1].owner_id
    r2 = [r for r in drawn_seq if r.round_number == 2]
    assert sorted(r.owner_id for r in r2) == [1, 2]
    if r1_last in (1, 2):
        assert r2[0].owner_id != r1_last
    # Round 3: only user 1 remains
    r3 = [r for r in drawn_seq if r.round_number == 3]
    assert [r.owner_id for r in r3] == [1]


# ---------------------------------------------------------------------------
# End-to-end API integration test
# ---------------------------------------------------------------------------


def test_full_tasting_lifecycle_and_top3_podium(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db_file = tmp_path / "test_tasting.db"
    monkeypatch.setenv("DB_PATH", str(db_file))
    init_db(db_file)

    client = TestClient(app)

    # 1. Initially uninitialized
    res = client.get("/api/state")
    assert res.status_code == 200
    assert res.json()["initialized"] is False

    # 2. Admin sets up tasting
    setup_res = client.post(
        "/api/setup",
        json={
            "title": "Herbst-Biertasting",
            "description": "Jeder bringt 2 Biere mit",
            "admin_name": "AdminMax",
            "admin_pin": "1234",
            "allow_self_rating": False,
        },
    )
    assert setup_res.status_code == 200
    admin_token = setup_res.json()["session_token"]
    invite_code = setup_res.json()["invite_code"]
    admin_headers = {"X-Session-Token": admin_token}

    # QR code SVG works
    qr_res = client.get("/api/qr")
    assert qr_res.status_code == 200
    assert "image/svg+xml" in qr_res.headers["content-type"]

    # 3. Two guests register using the invite link code
    g1 = client.post(
        "/api/auth/register",
        json={"name": "Lisa", "pin": "1111", "invite_code": invite_code},
    )
    assert g1.status_code == 200
    lisa_headers = {"X-Session-Token": g1.json()["session_token"]}

    g2 = client.post(
        "/api/auth/register",
        json={"name": "Tom", "pin": "2222", "invite_code": invite_code},
    )
    assert g2.status_code == 200
    tom_headers = {"X-Session-Token": g2.json()["session_token"]}

    # Wrong invite code fails
    bad_g = client.post(
        "/api/auth/register",
        json={"name": "Hacker", "pin": "9999", "invite_code": "WRONG1"},
    )
    assert bad_g.status_code == 403

    # 4. Admin customizes criteria (adds a new criterion)
    add_crit = client.post(
        "/api/admin/criteria",
        headers=admin_headers,
        json={"name": "Etikett", "description": "Design der Flasche", "weight": 0.5},
    )
    assert add_crit.status_code == 200

    state = client.get("/api/state", headers=admin_headers).json()
    criteria_ids = [c["id"] for c in state["criteria"]]
    assert len(criteria_ids) == 6

    # 5. Each participant registers 2 beers (6 beers total -> 2 rounds of 3)
    beer_ids: dict[str, int] = {}
    for headers, names in [
        (admin_headers, ["Max Helles", "Max IPA"]),
        (lisa_headers, ["Lisa Pils", "Lisa Stout"]),
        (tom_headers, ["Tom Weizen", "Tom Bock"]),
    ]:
        for bname in names:
            r = client.post("/api/beers", headers=headers, json={"name": bname, "style": "Craft"})
            assert r.status_code == 200
            beer_ids[bname] = r.json()["id"]

    # Non-admin cannot start tasting
    assert client.post("/api/admin/start", headers=lisa_headers).status_code == 403

    # Admin starts tasting
    assert client.post("/api/admin/start", headers=admin_headers).status_code == 200

    # 6. Draw all 6 beers round by round and cast votes
    # Target scores per beer so we get a clear deterministic Top 3:
    # Max IPA = 5, Lisa Stout = 4, Tom Bock = 3, others = 2
    target_stars = {
        "Max IPA": 5,
        "Lisa Stout": 4,
        "Tom Bock": 3,
        "Max Helles": 2,
        "Lisa Pils": 2,
        "Tom Weizen": 1,
    }
    drawn_owners: list[str] = []

    for i in range(6):
        draw_res = client.post("/api/admin/draw-next", headers=admin_headers)
        assert draw_res.status_code == 200
        drawn = draw_res.json()["drawn_beer"]
        drawn_owners.append(drawn["owner_name"])

        # Round assignment check
        expected_round = 1 if i < 3 else 2
        assert drawn["round_number"] == expected_round
        assert drawn["draw_order"] == i + 1

        # Everyone tries to vote; owner should be blocked (allow_self_rating=False)
        stars = target_stars[drawn["name"]]
        ratings_payload = {str(cid): stars for cid in criteria_ids}
        for uname, uheaders in [
            ("AdminMax", admin_headers),
            ("Lisa", lisa_headers),
            ("Tom", tom_headers),
        ]:
            vote_res = client.post(
                f"/api/beers/{drawn['id']}/vote",
                headers=uheaders,
                json={"ratings": ratings_payload, "comment": f"Notiz von {uname}"},
            )
            if uname == drawn["owner_name"]:
                assert vote_res.status_code == 403
            else:
                assert vote_res.status_code == 200

    # Verify zero consecutive duplicate owners across all 6 draws
    for prev, curr in zip(drawn_owners, drawn_owners[1:]):
        assert prev != curr

    # 7. Finish tasting and step through Top-3 Podium reveal
    assert client.post("/api/admin/finish", headers=admin_headers).status_code == 200

    # Stage 0: Guest sees NO podium places yet
    s0 = client.get("/api/state", headers=lisa_headers).json()
    assert s0["results"]["visible_podium"]["third"] is None
    assert s0["results"]["visible_podium"]["second"] is None
    assert s0["results"]["visible_podium"]["first"] is None

    # Stage 1: Platz 3 revealed (Tom Bock)
    assert client.post("/api/admin/reveal", headers=admin_headers, json={"stage": 1}).status_code == 200
    s1 = client.get("/api/state", headers=lisa_headers).json()
    assert s1["results"]["visible_podium"]["third"]["name"] == "Tom Bock"
    assert s1["results"]["visible_podium"]["second"] is None
    assert s1["results"]["visible_podium"]["first"] is None

    # Stage 3: Full Top 3 revealed (1: Max IPA, 2: Lisa Stout, 3: Tom Bock)
    assert client.post("/api/admin/reveal", headers=admin_headers, json={"stage": 3}).status_code == 200
    s3 = client.get("/api/state", headers=lisa_headers).json()
    assert s3["results"]["visible_podium"]["first"]["name"] == "Max IPA"
    assert s3["results"]["visible_podium"]["second"]["name"] == "Lisa Stout"
    assert s3["results"]["visible_podium"]["third"]["name"] == "Tom Bock"
    assert s3["results"]["leaderboard"] == []  # Full table still hidden until stage 4

    # Stage 4: Full leaderboard + category winners + scouts
    assert client.post("/api/admin/reveal", headers=admin_headers, json={"stage": 4}).status_code == 200
    s4 = client.get("/api/state", headers=lisa_headers).json()
    assert len(s4["results"]["leaderboard"]) == 6
    assert s4["results"]["leaderboard"][0]["name"] == "Max IPA"
    assert s4["results"]["leaderboard"][0]["average_score"] == 5.0
    assert len(s4["results"]["category_winners"]) == 6

    # Export CSV & JSON
    csv_res = client.get("/api/admin/export?format=csv", headers=admin_headers)
    assert csv_res.status_code == 200
    assert "Max IPA" in csv_res.text

    # Dry-run reset preserves users, beers, criteria, clears draws & votes
    reset_res = client.post("/api/admin/reset-tasting", headers=admin_headers)
    assert reset_res.status_code == 200
    after_reset = client.get("/api/state", headers=admin_headers).json()
    assert after_reset["event"]["status"] == "registration"
    assert len(after_reset["beers"]) == 6
    assert all(b["draw_order"] is None for b in after_reset["beers"])
