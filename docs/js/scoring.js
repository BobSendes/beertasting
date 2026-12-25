/**
 * Scoring, Top-3 Podium, Category Winners, Best Beer Scout, and CSV/JSON Export.
 */

export function computeResults({
  beers,
  criteria,
  votes,
  usersById,
  allowSelfRating = false,
}) {
  const sortedCriteria = [...criteria].sort(
    (a, b) => (a.sortOrder - b.sortOrder) || String(a.id).localeCompare(String(b.id))
  );
  const criteriaById = new Map(sortedCriteria.map((c) => [c.id, c]));

  // Group votes by beerId
  const votesByBeer = new Map();
  for (const v of votes) {
    if (!votesByBeer.has(v.beerId)) votesByBeer.set(v.beerId, []);
    votesByBeer.get(v.beerId).push(v);
  }

  const rankedBeers = beers.map((beer) => {
    const ownerName = usersById.get(beer.ownerId)?.name || "Unbekannt";
    const beerVotes = votesByBeer.get(beer.id) || [];

    const validVotes = beerVotes.filter((v) => {
      if (!allowSelfRating && v.userId === beer.ownerId) return false;
      const ratings = v.ratings || {};
      return Object.keys(ratings).some((cid) => criteriaById.has(cid));
    });

    const perCriterionValues = new Map();
    const perVoterWeighted = [];
    const comments = [];

    for (const v of beerVotes) {
      const txt = (v.comment || "").trim();
      if (txt) {
        comments.push({
          userName: usersById.get(v.userId)?.name || "Unbekannt",
          comment: txt,
        });
      }
    }

    for (const v of validVotes) {
      let wSum = 0;
      let wTot = 0;
      for (const [cid, rawStars] of Object.entries(v.ratings || {})) {
        const crit = criteriaById.get(cid);
        if (!crit) continue;
        const stars = Number(rawStars);
        if (!(stars >= 1 && stars <= 5)) continue;
        const weight = Number(crit.weight) || 1.0;
        if (!perCriterionValues.has(cid)) perCriterionValues.set(cid, []);
        perCriterionValues.get(cid).push(stars);
        wSum += stars * weight;
        wTot += weight;
      }
      if (wTot > 0) {
        perVoterWeighted.push(wSum / wTot);
      }
    }

    const criteriaScores = sortedCriteria.map((c) => {
      const vals = perCriterionValues.get(c.id) || [];
      const avg = vals.length > 0
        ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100
        : null;
      return {
        criterionId: c.id,
        name: c.name,
        weight: Number(c.weight) || 1.0,
        average: avg,
        votes: vals.length,
      };
    });

    const averageScore = perVoterWeighted.length > 0
      ? Math.round((perVoterWeighted.reduce((a, b) => a + b, 0) / perVoterWeighted.length) * 100) / 100
      : 0;

    return {
      id: beer.id,
      name: beer.name,
      brewery: beer.brewery || "",
      style: beer.style || "",
      abv: beer.abv || "",
      notes: beer.notes || "",
      imageData: beer.imageData || "",
      ownerId: beer.ownerId,
      ownerName,
      roundNumber: beer.roundNumber ?? null,
      drawOrder: beer.drawOrder ?? null,
      averageScore,
      voterCount: validVotes.length,
      hasVotes: validVotes.length > 0,
      criteriaScores,
      comments,
      rank: null,
    };
  });

  // Sort: rated first, highest score, highest voter count, earlier drawOrder
  rankedBeers.sort((a, b) => {
    if (a.hasVotes !== b.hasVotes) return a.hasVotes ? -1 : 1;
    if (b.averageScore !== a.averageScore) return b.averageScore - a.averageScore;
    if (b.voterCount !== a.voterCount) return b.voterCount - a.voterCount;
    return (a.drawOrder ?? 9999) - (b.drawOrder ?? 9999);
  });

  // Assign ranks (shared rank for exact ties)
  let prevScore = null;
  let prevRank = 0;
  rankedBeers.forEach((b, idx) => {
    if (!b.hasVotes) {
      b.rank = null;
      return;
    }
    if (prevScore !== null && b.averageScore === prevScore) {
      b.rank = prevRank;
    } else {
      b.rank = idx + 1;
      prevRank = idx + 1;
      prevScore = b.averageScore;
    }
  });

  const ratedOnly = rankedBeers.filter((b) => b.hasVotes);
  const podium = ratedOnly.slice(0, 3);

  // Category winners
  const categoryWinners = [];
  for (const c of sortedCriteria) {
    let bestBeer = null;
    let bestAvg = -1;
    for (const b of ratedOnly) {
      const entry = b.criteriaScores.find((x) => x.criterionId === c.id);
      if (entry && entry.average !== null && entry.average > bestAvg) {
        bestAvg = entry.average;
        bestBeer = b;
      }
    }
    if (bestBeer) {
      categoryWinners.push({
        criterionName: c.name,
        beerId: bestBeer.id,
        beerName: bestBeer.name,
        ownerName: bestBeer.ownerName,
        average: bestAvg,
      });
    }
  }

  // Best Beer Scout
  const ownerScores = new Map();
  for (const b of ratedOnly) {
    if (!ownerScores.has(b.ownerId)) ownerScores.set(b.ownerId, []);
    ownerScores.get(b.ownerId).push(b.averageScore);
  }
  const scouts = [...ownerScores.entries()].map(([uid, scores]) => ({
    userId: uid,
    userName: usersById.get(uid)?.name || "Unbekannt",
    averageScore: Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 100) / 100,
    ratedBeers: scores.length,
  }));
  scouts.sort((a, b) => (b.averageScore - a.averageScore) || (b.ratedBeers - a.ratedBeers));

  return {
    podium,
    leaderboard: rankedBeers,
    categoryWinners,
    scouts,
    totalRatedBeers: ratedOnly.length,
  };
}

export function buildCsvExport(results, criteria) {
  const sortedCriteria = [...criteria].sort(
    (a, b) => (a.sortOrder - b.sortOrder) || String(a.id).localeCompare(String(b.id))
  );
  const csvCell = (val) => {
    const s = String(val ?? "");
    return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = [
    "Platz",
    "Bier",
    "Brauerei",
    "Stil",
    "Mitgebracht von",
    "Durchschnitt",
    "Stimmen",
    ...sortedCriteria.map((c) => c.name),
  ];
  const rows = [header.map(csvCell).join(";")];
  for (const b of results.leaderboard) {
    const row = [
      b.rank ?? "-",
      b.name,
      b.brewery,
      b.style,
      b.ownerName,
      b.hasVotes ? b.averageScore.toFixed(2).replace(".", ",") : "-",
      b.voterCount,
      ...b.criteriaScores.map((cs) =>
        cs.average !== null ? cs.average.toFixed(2).replace(".", ",") : "-"
      ),
    ];
    rows.push(row.map(csvCell).join(";"));
  }
  return "\uFEFF" + rows.join("\r\n");
}
