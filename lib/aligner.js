import { tokenizeArabic } from './arabic.js';
import { overlapStats } from './similarity.js';

/**
 * Script alignment.
 *
 * The problem: we have the sermon written out and translated ahead of time,
 * but we don't know where the speaker currently is. Speakers skip lines,
 * repeat themselves, ad-lib for two minutes, then rejoin. So we run speech
 * recognition anyway and use it only to answer "which line is he on?"
 *
 * The approach is a monotonic pointer with a lookahead window. We score the
 * recognized words against a handful of candidate lines around the current
 * position and take the best one — but only if it clears a confidence
 * threshold. Below that we assume he's off-script and hand back to live
 * translation, without moving the pointer.
 */

/**
 * Weighted toward "how much of the heard fragment appears in this line",
 * which is what matters for position finding: the recogniser hands us a
 * clause, the script has a full sentence. The Dice term breaks ties in
 * favour of lines closer in length to what was heard.
 */
function similarity(heard, line) {
  const { overlap, precision } = overlapStats(heard, line);
  if (overlap === 0) return 0;
  const dice = (2 * overlap) / (heard.length + line.length);
  return 0.7 * precision + 0.3 * dice;
}

export class ScriptAligner {
  /**
   * @param {Array<{source: string, fr: string, en: string}>} segments  Arabic source lines
   * @param {object} options
   */
  constructor(segments, options = {}) {
    this.segments = segments || [];
    this.threshold = options.threshold ?? 0.42;
    this.lookahead = options.lookahead ?? 6;
    this.lookbehind = options.lookbehind ?? 2;

    this.tokenized = this.segments.map((s) => tokenizeArabic(s.source));
    this.pointer = 0;
    this.lastEmitted = -1;
    this.missStreak = 0;
  }

  reset() {
    this.pointer = 0;
    this.lastEmitted = -1;
    this.missStreak = 0;
  }

  /** Jump the pointer manually — the operator console exposes this. */
  seek(index) {
    const i = Number(index);
    if (!Number.isInteger(i) || this.segments.length === 0) return;
    this.pointer = Math.max(0, Math.min(i, this.segments.length - 1));
    this.lastEmitted = this.pointer - 1;
    this.missStreak = 0;
  }

  /**
   * @param {string} heard  a finalized transcript fragment
   * @returns {{matched: boolean, duplicate?: boolean, index?: number, segment?: object, score: number}}
   */
  match(heard) {
    const tokens = tokenizeArabic(heard);
    if (tokens.length < 2 || this.segments.length === 0) {
      return { matched: false, score: 0 };
    }

    // After several consecutive misses the speaker has probably jumped
    // somewhere unexpected, so widen the search to the whole script.
    const wide = this.missStreak >= 3;
    const start = wide ? 0 : Math.max(0, this.pointer - this.lookbehind);
    const end = wide
      ? this.segments.length
      : Math.min(this.segments.length, this.pointer + this.lookahead);

    let best = { index: -1, score: 0 };
    for (let i = start; i < end; i += 1) {
      const score = similarity(tokens, this.tokenized[i]);
      if (score > best.score) best = { index: i, score };
    }

    if (best.score < this.threshold) {
      this.missStreak += 1;
      return { matched: false, score: best.score };
    }

    this.missStreak = 0;
    this.pointer = best.index + 1;

    // One script line often spans several ASR fragments. Don't re-display
    // a line we just showed.
    if (best.index === this.lastEmitted) {
      return { matched: true, duplicate: true, index: best.index, score: best.score };
    }

    this.lastEmitted = best.index;
    return {
      matched: true,
      duplicate: false,
      index: best.index,
      segment: this.segments[best.index],
      score: best.score,
    };
  }

  get progress() {
    if (this.segments.length === 0) return 0;
    return Math.min(1, (this.lastEmitted + 1) / this.segments.length);
  }
}
