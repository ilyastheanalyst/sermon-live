/**
 * Arabic normalisation and line splitting.
 *
 * Arabic has many valid written forms for the same spoken words: diacritics,
 * alef and hamza variants, ta marbuta, tatweel. A recogniser and a stored text
 * disagree on all of them while representing identical speech, so everything
 * is flattened before comparison. (Finding verses is in quran.js.)
 */

const DIACRITICS = /[\u064B-\u0652\u0670\u06D6-\u06ED\u08F0-\u08FF\u0653-\u0655]/g;
const TATWEEL = /\u0640/g;

export function normalizeArabic(text) {
  return text
    .replace(DIACRITICS, '')
    .replace(TATWEEL, '')
    .replace(/[\u0622\u0623\u0625\u0671]/g, '\u0627') // آ أ إ ٱ -> ا
    .replace(/\u0624/g, '\u0648')                      // ؤ -> و
    .replace(/\u0626/g, '\u064A')                      // ئ -> ي
    .replace(/\u0649/g, '\u064A')                      // ى -> ي
    .replace(/\u0629/g, '\u0647')                      // ة -> ه
    .replace(/[^\u0621-\u064A\s]/g, ' ')               // drop punctuation, digits, latin
    .replace(/\s+/g, ' ')
    .trim();
}

// Extremely common words carry no positional information.
const STOPWORDS_AR = new Set([
  'من', 'في', 'على', 'الى', 'عن', 'مع', 'ان', 'انا', 'او', 'ثم', 'قد', 'لا',
  'ما', 'هو', 'هي', 'هم', 'هذا', 'هذه', 'ذلك', 'التي', 'الذي', 'كان', 'كل',
  'به', 'له', 'بها', 'وهو', 'وما', 'ولا', 'يا',
]);

export function tokenizeArabic(text) {
  return normalizeArabic(text)
    .split(' ')
    .filter((w) => w.length > 1 && !STOPWORDS_AR.has(w));
}

/**
 * Split Arabic prose into display-sized lines. Arabic sentences run long and
 * the usual western sentence terminators are unreliable, so we lean on the
 * Arabic full stop, question mark, and comma as well.
 */
export function segmentArabic(raw, maxChars = 110) {
  const paragraphs = raw
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const out = [];

  for (const para of paragraphs) {
    const parts = para.match(/[^.؟!۔]+[.؟!۔]+|[^.؟!۔]+$/g) || [para];

    for (const part of parts) {
      const s = part.trim();
      if (!s) continue;

      if (s.length <= maxChars) {
        out.push(s);
        continue;
      }

      // Long sentence: break at Arabic comma, then at conjunction "و" if we
      // still have nothing shorter to work with.
      const clauses = s.split(/(?<=[،؛:])\s+/);
      let buffer = '';
      for (const clause of clauses) {
        if (buffer && buffer.length + clause.length + 1 > maxChars) {
          out.push(buffer);
          buffer = clause;
        } else {
          buffer = buffer ? `${buffer} ${clause}` : clause;
        }
      }
      if (buffer) out.push(buffer);
    }
  }

  return out;
}
