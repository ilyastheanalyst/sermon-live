/**
 * Finds Qur'anic quotations in recognised speech.
 *
 * The audience can't read Arabic, so nobody in the room will notice a wrong
 * verse. Two rules follow from that:
 *
 *   - Never guess. Many verses share an opening ("O you who have believed,
 *     fear Allah" starts several). When what was heard fits more than one,
 *     wait for more words; if none come, don't claim a verse.
 *   - Word order counts. Sharing vocabulary with a verse isn't quoting it.
 *
 * The Qur'an is held as one long run of words, and speech is locally aligned
 * against it. That finds a verse inside a longer utterance (introduction
 * before, commentary after) and passages that cross verse boundaries.
 */

import { normalizeArabic } from './arabic.js';

const MIN_WORDS = 5;          // for a quotation of part of a verse
const MIN_WORDS_COMPLETE = 4; // for a verse quoted in full
const MIN_IDENTITY = 0.8;     // share of the words in the span that must agree
const TIE_MARGIN = 2.5;       // scores this close are treated as equally good
const SHORT_PARTIAL = 8;      // a part of a verse shorter than this...
const SHORT_IDENTITY = 0.9;   // ...must agree almost word for word
const MAX_HELD_WORDS = 30;

const EXACT = 2, CLOSE = 1, WRONG = -2, GAP = -1.5;

// "Allah the Exalted says" and the like: introduces a quotation.
const MARKERS = new Set([
  'قال', 'يقول', 'وقال', 'ويقول', 'فقال', 'كما', 'تعالي', 'وتعالي', 'سبحانه', 'عز', 'وجل', 'جل', 'جلاله',
  'وعلا', 'الله', 'ربنا', 'المولي', 'الحق', 'في', 'كتابه', 'الكريم', 'العزيز',
]);
// Everyday remembrances that also occur inside a verse. Said on their own they
// aren't a quotation, and showing the surrounding verse would be wrong.
const FORMULAS = [
  'لا إله إلا الله وحده لا شريك له له الملك وله الحمد وهو على كل شيء قدير',
  'يحيي ويميت وهو على كل شيء قدير',
  'أستغفر الله لي ولكم فاستغفروه إنه هو الغفور الرحيم',
].map((f) => ` ${words(f).map((x) => x.w).join(' ')} `);
const SAYS = new Set(['قال', 'يقول', 'وقال', 'ويقول', 'فقال', 'قوله', 'وقوله']);
const EXALTED = new Set(['تعالي', 'وتعالي', 'سبحانه', 'وجل', 'جلاله', 'وعلا']);

/** Words with their position in the original text. "يا أيها" counts as one word, however it was written. */
function words(text) {
  const out = [];
  for (const m of text.matchAll(/\S+/g)) {
    for (const w of normalizeArabic(m[0]).split(' ')) {
      if (!w) continue;
      const prev = out[out.length - 1];
      if (prev?.w === 'يا') { prev.w += w; prev.end = m.index + m[0].length; continue; }
      out.push({ w, start: m.index, end: m.index + m[0].length });
    }
  }
  return out;
}

/** One edit for ordinary words, two for long ones, none for very short ones. */
function close(a, b) {
  const max = Math.min(a.length, b.length) >= 7 ? 2 : 1;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > max) return false;
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length] <= max;
}

export class QuranMatcher {
  /**
   * @param {Array<[number, number, string, string, string]>} rows  surah, ayah, ar, fr, en
   * @param {Array<{ref, ar, fr, en}>} excerpts  established translations of
   *        well-known parts of long verses, shown instead of the whole verse
   *        when only that part is quoted
   */
  constructor(rows, excerpts = []) {
    this.ayahs = [];
    this.stream = [];   // every word of the Qur'an
    this.owner = [];    // stream position -> ayah index
    this.pairs = new Map(); // "word word" -> positions

    for (const [surah, ayah, ar, fr, en] of rows) {
      const ws = words(ar).map((x) => x.w);
      this.ayahs.push({
        ref: `${surah}:${ayah}`, surah, ayah, ar, fr, en, key: ws.join(' '),
        from: this.stream.length, to: this.stream.length + ws.length,
      });
      for (const w of ws) { this.stream.push(w); this.owner.push(this.ayahs.length - 1); }
    }
    for (let i = 0; i + 1 < this.stream.length; i += 1) {
      const k = `${this.stream[i]} ${this.stream[i + 1]}`;
      if (this.pairs.has(k)) this.pairs.get(k).push(i); else this.pairs.set(k, [i]);
    }

    this.excerpts = [];
    for (const e of excerpts) {
      const heard = words(e.ar);
      const hit = this.align(heard, 0, heard.length)[0];
      if (!hit || hit.exact < heard.length) throw new Error(`Excerpt ${e.ref} was not found word for word in the Qur'an`);
      this.excerpts.push({ ...e, from: hit.qFrom, to: hit.qTo });
    }
  }

  get size() { return this.ayahs.length; }

  /** Best local alignment of heard[lo, hi) against stream[qLo, qHi). */
  window(heard, lo, hi, qLo, qHi) {
    const n = hi - lo, m = qHi - qLo, W = m + 1;
    const score = new Float32Array((n + 1) * W), step = new Uint8Array((n + 1) * W);
    let best = 0, at = 0;
    for (let i = 1; i <= n; i += 1) {
      const h = heard[lo + i - 1].w;
      for (let j = 1; j <= m; j += 1) {
        const q = this.stream[qLo + j - 1];
        const kind = h === q ? EXACT : close(h, q) ? CLOSE : WRONG;
        const c = i * W + j;
        let s = score[c - W - 1] + kind, d = 1;
        if (score[c - W] + GAP > s) { s = score[c - W] + GAP; d = 2; }
        if (score[c - 1] + GAP > s) { s = score[c - 1] + GAP; d = 3; }
        if (s <= 0) { s = 0; d = 0; }
        score[c] = s; step[c] = d;
        if (s > best) { best = s; at = c; }
      }
    }
    if (!best) return null;

    let c = at, exact = 0, near = 0, length = 0;
    while (step[c]) {
      const i = Math.floor(c / W), j = c % W, d = step[c];
      length += 1;
      if (d === 1) {
        const h = heard[lo + i - 1].w, q = this.stream[qLo + j - 1];
        if (h === q) exact += 1; else if (close(h, q)) near += 1;
      }
      c -= d === 1 ? W + 1 : d === 2 ? W : 1;
    }
    return {
      score: best, exact, matched: exact + near, identity: (exact + near) / length,
      from: lo + Math.floor(c / W), to: lo + Math.floor(at / W),
      qFrom: qLo + (c % W), qTo: qLo + (at % W),
    };
  }

  /** Every place in the Qur'an that aligns with heard[lo, hi), best first. */
  align(heard, lo, hi) {
    const votes = new Map(); // coarse diagonal -> shared word pairs
    for (let i = lo; i + 1 < hi; i += 1) {
      for (const p of this.pairs.get(`${heard[i].w} ${heard[i + 1].w}`) || []) {
        const d = Math.floor((p - i) / 4);
        votes.set(d, (votes.get(d) || 0) + 1);
      }
    }
    const tops = [...votes].sort((a, b) => b[1] - a[1]).slice(0, 60);

    const hits = [];
    for (const [d] of tops) {
      const qLo = Math.max(0, d * 4 + lo - 4), qHi = Math.min(this.stream.length, d * 4 + hi + 8);
      if (qHi <= qLo) continue;
      const hit = this.window(heard, lo, hi, qLo, qHi);
      if (hit) hits.push(hit);
    }
    hits.sort((a, b) => b.score - a.score || a.qFrom - b.qFrom);
    return hits.filter((h, i) => !hits.slice(0, i).some((o) => h.qFrom < o.qTo && o.qFrom < h.qTo));
  }

  /** The verses a hit covers. A verse only brushed at the edge is left out. */
  covered(hit) {
    const out = [];
    for (let a = this.owner[hit.qFrom]; a <= this.owner[hit.qTo - 1]; a += 1) {
      const v = this.ayahs[a], n = Math.min(hit.qTo, v.to) - Math.max(hit.qFrom, v.from);
      out.push({ a, n, coverage: n / (v.to - v.from) });
    }
    const most = Math.max(...out.map((x) => x.n));
    return out.filter((x) => x.n === most || x.n >= 3 || x.coverage >= 0.5);
  }

  /**
   * @returns {null | {hit, verses, status: 'verse'|'ambiguous'}}
   */
  find(heard, lo, hi, final) {
    const hits = this.align(heard, lo, hi).map((hit) => {
      const verses = this.covered(hit);
      return { hit, verses, complete: verses.every((v) => v.coverage >= 0.9), key: verses.map((v) => this.ayahs[v.a].key).join('|') };
    });
    const top = hits.find(({ hit, complete }) => {
      if (complete) return hit.identity >= MIN_IDENTITY && hit.matched >= MIN_WORDS_COMPLETE;
      if (hit.matched < MIN_WORDS) return false;
      if (hit.identity < (hit.matched < SHORT_PARTIAL ? SHORT_IDENTITY : MIN_IDENTITY)) return false;
      const span = ` ${heard.slice(hit.from, hit.to).map((h) => h.w).join(' ')} `;
      return !FORMULAS.some((f) => f.includes(span));
    });
    if (!top) return null;

    const ties = hits.filter((h) => h.hit.score >= top.hit.score - TIE_MARGIN && h.hit.identity >= MIN_IDENTITY - 0.1
      && h.hit.from < top.hit.to && top.hit.from < h.hit.to);
    const distinct = (list) => new Set(list.map((h) => h.key)).size;
    if (distinct(ties) <= 1) return { ...top, status: 'verse' };

    // Word for word a whole verse, and elsewhere only a piece of one: it's
    // the whole verse. Unless a longer verse starts the same way (3:2 is also
    // the opening of Ayat al-Kursi) and the speaker may still be going.
    const whole = ties.filter((h) => h.complete && h.hit.score === ties[0].hit.score);
    if (distinct(whole) === 1) {
      const mayGoOn = !final && top.hit.to >= hi - 1 && ties.some((h) => !h.complete
        && h.hit.qFrom === this.ayahs[h.verses[0].a].from);
      if (!mayGoOn) return { ...whole[0], status: 'verse' };
    }
    return { ...top, status: 'ambiguous' };
  }

  /**
   * Splits an utterance into scripture and ordinary speech, in spoken order.
   *
   * @param {string} text
   * @param {{final?: boolean, last?: null | {pos: number, a: number}}} options
   *   final: nothing more is coming, so don't ask to wait.
   *   last:  where the previous quotation stopped, so a verse split across
   *          two utterances is followed rather than looked up afresh.
   * @returns {{pieces: Array, hold: string, last: object|null}}
   *   hold: trailing text to prepend to the next utterance.
   */
  analyse(text, { final = true, last = null } = {}) {
    const heard = words(text);
    const slice = (a, b) => (b > a ? text.slice(heard[a].start, heard[b - 1].end) : '');
    const pieces = [];
    let hold = '', next = null, start = 0;

    const speech = (a, b, extra = {}) => { if (b > a) pieces.push({ type: 'speech', text: slice(a, b), from: a, to: b, ...extra }); };
    const verse = (hit, verses, shownUpTo = -1) => {
      const lastA = verses[verses.length - 1].a;
      next = { pos: hit.qTo, a: Math.max(lastA, shownUpTo) };
      const excerpt = shownUpTo < 0 && this.excerpts.find((e) => hit.qFrom >= e.from - 1 && hit.qTo <= e.to + 1);
      const list = excerpt
        ? [{ ref: excerpt.ref, ar: excerpt.ar, fr: excerpt.fr, en: excerpt.en, partial: false }]
        : verses.filter((v) => v.a > shownUpTo).map((v) => {
          const { ref, ar, fr, en } = this.ayahs[v.a];
          return { ref, ar, fr, en, partial: v.coverage < 0.9 };
        });
      pieces.push({ type: 'verse', text: slice(hit.from, hit.to), verses: list, score: hit.identity, from: hit.from, to: hit.to });
    };

    // Is this the rest of the verse we were in?
    if (last && heard.length >= 2 && last.pos < this.stream.length) {
      const n = Math.min(heard.length, 60);
      const hit = this.window(heard, 0, n, Math.max(0, last.pos - 2), Math.min(this.stream.length, last.pos + n + 6));
      if (hit && hit.from <= 1 && hit.qFrom <= last.pos + 2 && hit.identity >= MIN_IDENTITY
        && (hit.matched >= 3 || hit.to - hit.from === heard.length)) {
        verse(hit, this.covered(hit), last.a);
        start = hit.to;
      }
    }

    const scan = (lo, hi) => {
      if (hi - lo < 2) { speech(lo, hi); return; }
      const found = this.find(heard, lo, hi, final);
      const atEnd = hi === heard.length;

      if (!found) {
        // "Allah the Exalted says:" and only a few words so far.
        const says = atEnd && !final ? this.unfinishedQuote(heard, lo, hi) : -1;
        if (says >= 0) { speech(lo, says); hold = slice(says, hi); } else speech(lo, hi);
        return;
      }

      const { hit, verses, status } = found;
      if (status === 'ambiguous') {
        if (!final && atEnd && hit.to >= hi - 1 && hi - hit.from <= MAX_HELD_WORDS) {
          if (hit.from > lo) scan(lo, hit.from);
          hold = slice(hit.from, hi);
          return;
        }
        speech(lo, hi, { uncertain: true });
        return;
      }
      if (hit.from > lo) scan(lo, hit.from);
      verse(hit, verses);
      if (hit.to < hi) scan(hit.to, hi);
    };
    if (start < heard.length) scan(start, heard.length);

    pieces.sort((a, b) => a.from - b.from);
    const kept = pieces.filter((p, i) => {
      if (p.type === 'verse') return p.verses.length > 0;
      const before = pieces[i - 1]?.type === 'verse', after = pieces[i + 1]?.type === 'verse' || (hold && i === pieces.length - 1);
      // Next to a verse, drop the "Allah says" that introduces it and stray
      // single words, which are nearly always a misheard edge of the verse.
      if (after && heard.slice(p.from, p.to).every((h) => MARKERS.has(h.w))) return false;
      return !((before || after) && p.to - p.from === 1);
    });
    const tail = pieces[pieces.length - 1];
    // Only follow on from a verse if the utterance ended inside it.
    const follows = tail?.type === 'verse' && !hold;
    return { pieces: kept.map(({ from, to, ...p }) => p), hold, last: follows ? next : null };
  }

  /** Index where a "قال تعالى" with too few words after it begins, or -1. */
  unfinishedQuote(heard, lo, hi) {
    for (let i = hi - 1; i >= Math.max(lo, hi - 8); i -= 1) {
      if (!EXALTED.has(heard[i].w)) continue;
      if (hi - i - 1 === 0 || hi - i - 1 >= MIN_WORDS) return -1;
      if (!heard.slice(Math.max(lo, i - 4), i).some((h) => SAYS.has(h.w))) return -1;
      return i + 1;
    }
    return -1;
  }
}
