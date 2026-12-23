/**
 * Token-bag overlap, used by script alignment: how many heard tokens appear in
 * the candidate, counted with multiplicity.
 */

export function overlapStats(heard, candidate) {
  if (heard.length === 0 || candidate.length === 0) {
    return { overlap: 0, precision: 0, recall: 0 };
  }

  const counts = new Map();
  for (const t of candidate) counts.set(t, (counts.get(t) || 0) + 1);

  let overlap = 0;
  for (const t of heard) {
    const n = counts.get(t) || 0;
    if (n > 0) {
      overlap += 1;
      counts.set(t, n - 1);
    }
  }

  return {
    overlap,
    precision: overlap / heard.length,   // how much of what we heard is in the candidate
    recall: overlap / candidate.length,  // how much of the candidate we heard
  };
}
