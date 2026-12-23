import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { QuranMatcher } from '../lib/quran.js';

const load = async (f) => JSON.parse(await readFile(new URL(`../config/${f}`, import.meta.url)));
const m = new QuranMatcher(await load('quran.json'), await load('excerpts.json'));

/** "[2:153]" for a verse, "text" for speech, "?text" for undecided speech. */
const read = (text, options) => m.analyse(text, options).pieces.map((p) =>
  p.type === 'verse' ? `[${p.verses.map((v) => v.ref).join(',')}]` : `${p.uncertain ? '?' : ''}${p.text}`);

const FEAR_ALLAH = 'يا أيها الذين آمنوا اتقوا الله';

describe('finding verses', () => {
  for (const [text, ref] of [
    ['يا أيها الذين آمنوا استعينوا بالصبر والصلاة إن الله مع الصابرين', '2:153'],
    ['ومن يتق الله يجعل له مخرجا ويرزقه من حيث لا يحتسب', '65:2-3'],
    ['فان مع العسر يسرا ان مع العسر يسرا', '94:5,94:6'],
    ['قال تعالى وتزودوا فإن خير الزاد التقوى', '2:197'],
    ['الحمد لله رب العالمين', '1:2'],
    ['قل هو الله أحد الله الصمد لم يلد ولم يولد', '112:1,112:2,112:3'],
    [`${FEAR_ALLAH} وكونوا مع الصادقين`, '9:119'],
    [`${FEAR_ALLAH} وابتغوا إليه الوسيلة`, '5:35'],
    [`${FEAR_ALLAH} ولتنظر نفس ما قدمت لغد`, '59:18'],
    [`${FEAR_ALLAH} وقولوا قولا سديدا`, '33:70'],
  ]) test(`${ref}: ${text.slice(0, 45)}`, () => assert.deepEqual(read(text), [`[${ref}]`]));

  test('every full verse of up to 40 words is found as itself (sample)', () => {
    for (let i = 0; i < m.ayahs.length; i += 23) {
      const a = m.ayahs[i];
      const n = a.key.split(' ').length;
      if (n < 4 || n > 40) continue;
      const refs = m.analyse(a.ar).pieces.flatMap((p) => p.verses || [{ ref: 'speech' }]).map((v) => v.ref);
      assert.ok(refs.every((r) => m.ayahs.find((x) => x.ref === r)?.key === a.key), `${a.ref} -> ${refs}`);
    }
  });

  test('explanation in the same breath is kept apart from the verse', () => {
    const after = 'فهذه الآية العظيمة جمعت الخير كله';
    assert.deepEqual(read(`إن الله يأمر بالعدل والإحسان وإيتاء ذي القربى ${after}`), ['[16:90]', after]);
  });

  test('a verse split over two utterances is followed', () => {
    const first = m.analyse('إن الله يأمر بالعدل والإحسان وإيتاء ذي القربى', { final: false });
    // Same verse, already on screen: nothing new to show, nothing translated.
    assert.deepEqual(read('وينهى عن الفحشاء والمنكر والبغي', { final: false, last: first.last }), []);
  });
});

describe('never guessing', () => {
  test('words that fit several verses are held for more', () => {
    const r = m.analyse(FEAR_ALLAH, { final: false });
    assert.deepEqual(r.pieces, []);
    assert.equal(r.hold, FEAR_ALLAH);
  });

  test('and claimed as no verse when nothing more comes', () => {
    assert.deepEqual(read(FEAR_ALLAH), [`?${FEAR_ALLAH}`]);
  });

  for (const text of [
    'إخواني الكرام أريد أن أحدثكم اليوم عن الصبر في حياتنا',
    'الحمد لله نحمده ونستعينه ونستغفره ونتوب إليه',
    'أما بعد فإن خير الحديث كتاب الله وخير الهدي هدي محمد صلى الله عليه وسلم',
    'لا إله إلا الله وحده لا شريك له له الملك وله الحمد وهو على كل شيء قدير',
    'أقول قولي هذا وأستغفر الله لي ولكم فاستغفروه إنه هو الغفور الرحيم',
    'يا أيها الناس إنكم تحشرون إلى الله حفاة عراة غرلا',
    'قال رسول الله صلى الله عليه وسلم إنما الأعمال بالنيات',
    'إن الله هو الحي القيوم الذي يرزق عباده في السماوات والأرض',
    'إن الله',
  ]) test(`not a verse: ${text.slice(0, 45)}`, () => assert.ok(!read(text).some((p) => p.startsWith('[')), read(text).join(' | ')));
});
