/**
 * Token-bag overlap, shared by verse matching and script alignment.
 *
 * Both callers want the same raw numbers — how many heard tokens appear in
 * the candidate, counted with multiplicity — and then weigh them differently.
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

/** Balanced F-score: both sides must agree. */
export function fScore({ precision, recall }) {
  return precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
}
