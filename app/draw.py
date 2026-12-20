"""Round-robin randomized beer draw engine.

Rules guaranteed by this module:
1. Beers are drawn round by round: in each round, every participant who still has
   undrawn beers gets exactly one beer drawn before the next round starts.
2. Within each round, the order of participants is randomized, and which of a
   participant's remaining beers is selected is also randomized.
3. Cross-round boundary guarantee: if there are at least 2 eligible participants
   at the start of a new round, the participant who went last in the previous round
   will NEVER be drawn first in the new round (preventing back-to-back turns).
"""

from __future__ import annotations

import random
from dataclasses import dataclass
from typing import Sequence


@dataclass(frozen=True)
class BeerCandidate:
    beer_id: int
    owner_id: int
    round_number: int | None
    draw_order: int | None


@dataclass(frozen=True)
class DrawResult:
    beer_id: int
    owner_id: int
    round_number: int
    draw_order: int


def pick_next_beer(
    beers: Sequence[BeerCandidate],
    current_round: int,
    rng: random.Random | None = None,
) -> DrawResult | None:
    """Pick the next beer to taste respecting round-robin & no-back-to-back rules.

    Returns None if no undrawn beers remain.
    """
    gen = rng or random.SystemRandom()

    undrawn = [b for b in beers if b.draw_order is None]
    if not undrawn:
        return None

    drawn = sorted(
        [b for b in beers if b.draw_order is not None],
        key=lambda b: b.draw_order or 0,
    )

    last_draw_order = drawn[-1].draw_order if drawn else 0
    last_owner_id = drawn[-1].owner_id if drawn else None

    target_round = max(current_round, 1)

    # Owners who still have at least one undrawn beer
    undrawn_by_owner: dict[int, list[BeerCandidate]] = {}
    for beer in undrawn:
        undrawn_by_owner.setdefault(beer.owner_id, []).append(beer)

    # Owners who have already had a beer drawn in target_round
    owners_already_in_round = {
        b.owner_id for b in drawn if b.round_number == target_round
    }

    eligible_owners = [
        owner_id
        for owner_id in undrawn_by_owner
        if owner_id not in owners_already_in_round
    ]

    # If everyone with remaining beers has already had a turn in target_round,
    # advance to the next round.
    if not eligible_owners:
        target_round += 1
        eligible_owners = list(undrawn_by_owner.keys())

    # Prevent same person going twice in a row across round boundaries
    # whenever another eligible participant exists.
    candidates = eligible_owners
    if len(eligible_owners) > 1 and last_owner_id in eligible_owners:
        candidates = [o for o in eligible_owners if o != last_owner_id]

    chosen_owner = gen.choice(candidates)
    chosen_beer = gen.choice(undrawn_by_owner[chosen_owner])

    return DrawResult(
        beer_id=chosen_beer.beer_id,
        owner_id=chosen_owner,
        round_number=target_round,
        draw_order=last_draw_order + 1,
    )
