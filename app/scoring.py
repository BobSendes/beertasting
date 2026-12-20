"""Scoring, leaderboard, Top-3 podium, and bonus awards computation."""

from __future__ import annotations

from collections import defaultdict
from typing import Any


def compute_results(
    beers: list[dict[str, Any]],
    criteria: list[dict[str, Any]],
    ratings: list[dict[str, Any]],
    comments: list[dict[str, Any]],
    users_by_id: dict[int, dict[str, Any]],
    allow_self_rating: bool = False,
) -> dict[str, Any]:
    """Compute ranked beer scores, Top 3 podium, category winners, and best scout."""
    criteria_by_id = {c["id"]: c for c in criteria}
    sorted_criteria = sorted(criteria, key=lambda c: (c["sort_order"], c["id"]))

    # Group ratings: beer_id -> user_id -> criterion_id -> stars
    ratings_map: dict[int, dict[int, dict[int, int]]] = defaultdict(lambda: defaultdict(dict))
    for r in ratings:
        beer_id = r["beer_id"]
        user_id = r["user_id"]
        criterion_id = r["criterion_id"]
        if criterion_id not in criteria_by_id:
            continue
        ratings_map[beer_id][user_id][criterion_id] = r["stars"]

    # Group comments: beer_id -> list of {user_name, comment}
    comments_by_beer: dict[int, list[dict[str, str]]] = defaultdict(list)
    for cm in comments:
        text = (cm.get("comment") or "").strip()
        if not text:
            continue
        author = users_by_id.get(cm["user_id"], {}).get("name", "Unbekannt")
        comments_by_beer[cm["beer_id"]].append({"user_name": author, "comment": text})

    ranked_beers: list[dict[str, Any]] = []

    for beer in beers:
        beer_id = beer["id"]
        owner_id = beer["owner_id"]
        owner_name = users_by_id.get(owner_id, {}).get("name", "Unbekannt")

        user_ratings = ratings_map.get(beer_id, {})
        # Filter out self-ratings if disabled
        valid_user_ratings = {
            uid: crit_scores
            for uid, crit_scores in user_ratings.items()
            if (allow_self_rating or uid != owner_id) and crit_scores
        }

        per_criterion_values: dict[int, list[int]] = defaultdict(list)
        per_voter_weighted: list[float] = []

        for uid, crit_scores in valid_user_ratings.items():
            w_sum = 0.0
            w_total = 0.0
            for cid, stars in crit_scores.items():
                weight = float(criteria_by_id[cid].get("weight", 1.0)) or 1.0
                per_criterion_values[cid].append(stars)
                w_sum += stars * weight
                w_total += weight
            if w_total > 0:
                per_voter_weighted.append(w_sum / w_total)

        criterion_breakdown = []
        for c in sorted_criteria:
            vals = per_criterion_values.get(c["id"], [])
            avg_c = round(sum(vals) / len(vals), 2) if vals else None
            criterion_breakdown.append(
                {
                    "criterion_id": c["id"],
                    "name": c["name"],
                    "weight": float(c.get("weight", 1.0)),
                    "average": avg_c,
                    "votes": len(vals),
                }
            )

        if per_voter_weighted:
            overall_avg = round(sum(per_voter_weighted) / len(per_voter_weighted), 2)
        else:
            overall_avg = 0.0

        ranked_beers.append(
            {
                "id": beer_id,
                "name": beer["name"],
                "brewery": beer.get("brewery", ""),
                "style": beer.get("style", ""),
                "abv": beer.get("abv", ""),
                "notes": beer.get("notes", ""),
                "owner_id": owner_id,
                "owner_name": owner_name,
                "round_number": beer.get("round_number"),
                "draw_order": beer.get("draw_order"),
                "average_score": overall_avg,
                "voter_count": len(valid_user_ratings),
                "has_votes": len(valid_user_ratings) > 0,
                "criteria_scores": criterion_breakdown,
                "comments": comments_by_beer.get(beer_id, []),
            }
        )

    # Sort beers: rated beers first, highest average score, then voter_count, then name
    ranked_beers.sort(
        key=lambda b: (
            1 if b["has_votes"] else 0,
            b["average_score"],
            b["voter_count"],
            -(b["draw_order"] or 9999),
        ),
        reverse=True,
    )

    # Assign competition ranks (1, 2, 3...) - ties share rank if identical score & has_votes
    prev_score: float | None = None
    prev_rank = 0
    for idx, beer in enumerate(ranked_beers, start=1):
        if not beer["has_votes"]:
            beer["rank"] = None
            continue
        if prev_score is not None and beer["average_score"] == prev_score:
            beer["rank"] = prev_rank
        else:
            beer["rank"] = idx
            prev_rank = idx
            prev_score = beer["average_score"]

    rated_only = [b for b in ranked_beers if b["has_votes"]]
    podium = rated_only[:3]

    # Category winners (for each criterion, highest average with >= 1 vote)
    category_winners = []
    for c in sorted_criteria:
        cid = c["id"]
        best_beer = None
        best_avg = -1.0
        for b in rated_only:
            entry = next((x for x in b["criteria_scores"] if x["criterion_id"] == cid), None)
            if entry and entry["average"] is not None:
                if entry["average"] > best_avg:
                    best_avg = entry["average"]
                    best_beer = b
        if best_beer is not None:
            category_winners.append(
                {
                    "criterion_name": c["name"],
                    "beer_id": best_beer["id"],
                    "beer_name": best_beer["name"],
                    "owner_name": best_beer["owner_name"],
                    "average": best_avg,
                }
            )

    # Best Beer Scout (participant with highest average across their rated beers)
    owner_scores: dict[int, list[float]] = defaultdict(list)
    for b in rated_only:
        owner_scores[b["owner_id"]].append(b["average_score"])

    scouts = []
    for oid, scores in owner_scores.items():
        scouts.append(
            {
                "user_id": oid,
                "user_name": users_by_id.get(oid, {}).get("name", "Unbekannt"),
                "average_score": round(sum(scores) / len(scores), 2),
                "rated_beers": len(scores),
            }
        )
    scouts.sort(key=lambda s: (s["average_score"], s["rated_beers"]), reverse=True)

    return {
        "podium": podium,
        "leaderboard": ranked_beers,
        "category_winners": category_winners,
        "scouts": scouts,
        "total_rated_beers": len(rated_only),
    }
