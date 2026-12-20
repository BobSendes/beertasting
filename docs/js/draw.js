/**
 * Round-robin randomized beer draw engine.
 *
 * Rules guaranteed:
 * 1. Round by round: every participant who still has undrawn beers gets exactly
 *    one beer drawn per round before the next round starts.
 * 2. Random order within each round + random selection among a participant's remaining beers.
 * 3. Cross-round boundary guarantee: if >= 2 participants are eligible at the start of
 *    a new round, the participant who went last in the previous round will NEVER go first
 *    in the new round (preventing back-to-back turns).
 */

function randomInt(maxExclusive) {
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    return arr[0] % maxExclusive;
  }
  return Math.floor(Math.random() * maxExclusive);
}

function randomChoice(items) {
  return items[randomInt(items.length)];
}

/**
 * @param {Array<{id: string, ownerId: string, roundNumber: number|null, drawOrder: number|null}>} beers
 * @param {number} currentRound
 * @returns {{beerId: string, ownerId: string, roundNumber: number, drawOrder: number}|null}
 */
export function pickNextBeer(beers, currentRound = 0) {
  const undrawn = beers.filter((b) => b.drawOrder == null);
  if (undrawn.length === 0) return null;

  const drawn = beers
    .filter((b) => b.drawOrder != null)
    .sort((a, b) => (a.drawOrder || 0) - (b.drawOrder || 0));

  const lastDrawOrder = drawn.length > 0 ? drawn[drawn.length - 1].drawOrder : 0;
  const lastOwnerId = drawn.length > 0 ? drawn[drawn.length - 1].ownerId : null;

  let targetRound = Math.max(Number(currentRound) || 0, 1);

  /** @type {Map<string, Array>} */
  const undrawnByOwner = new Map();
  for (const beer of undrawn) {
    if (!undrawnByOwner.has(beer.ownerId)) {
      undrawnByOwner.set(beer.ownerId, []);
    }
    undrawnByOwner.get(beer.ownerId).push(beer);
  }

  const ownersAlreadyInRound = new Set(
    drawn.filter((b) => b.roundNumber === targetRound).map((b) => b.ownerId)
  );

  let eligibleOwners = [...undrawnByOwner.keys()].filter(
    (ownerId) => !ownersAlreadyInRound.has(ownerId)
  );

  // Advance to next round once everyone with remaining beers has had a turn in targetRound
  if (eligibleOwners.length === 0) {
    targetRound += 1;
    eligibleOwners = [...undrawnByOwner.keys()];
  }

  // Prevent same participant going twice in a row across round boundaries
  let candidates = eligibleOwners;
  if (eligibleOwners.length > 1 && lastOwnerId && eligibleOwners.includes(lastOwnerId)) {
    candidates = eligibleOwners.filter((o) => o !== lastOwnerId);
  }

  const chosenOwner = randomChoice(candidates);
  const chosenBeer = randomChoice(undrawnByOwner.get(chosenOwner));

  return {
    beerId: chosenBeer.id,
    ownerId: chosenOwner,
    roundNumber: targetRound,
    drawOrder: lastDrawOrder + 1,
  };
}
