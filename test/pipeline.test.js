/**
 * Run with:  npm test
 *
 * No keys and no network needed: translation providers are exercised against
 * a stubbed fetch.
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { VerseMatcher, normalizeArabic, segmentArabic } from '../lib/arabic.js';
import { ScriptAligner } from '../lib/aligner.js';
import { translateMulti, applyGlossary, loadGlossary, parseClaudeReply, providerName } from '../lib/translate.js';

const verses = JSON.parse(await readFile(new URL('../config/verses.json', import.meta.url)));
const matcher = new VerseMatcher(verses);

describe('Arabic normalisation', () => {
  test('spelling variants collapse to one form', () => {
    const variants = [
      'إِنَّ اللَّهَ مَعَ الصَّابِرِينَ',
      'ان الله مع الصابرين',
      'إن اللّه مع الصّابرين',
    ];
    assert.equal(new Set(variants.map(normalizeArabic)).size, 1);
  });
});

describe('verse matching', () => {
  const quotes = [
    ['يا أيها الذين آمنوا استعينوا بالصبر والصلاة إن الله مع الصابرين', '2:153'],
    ['ومن يتق الله يجعل له مخرجا ويرزقه من حيث لا يحتسب', '65:2-3'],
    ['فان مع العسر يسرا ان مع العسر يسرا', '94:5-6'],
    ['وتزودوا فإن خير الزاد التقوى', '2:197'],
    ['قال تعالى وتزودوا فإن خير الزاد التقوى', '2:197'],
  ];

  for (const [text, ref] of quotes) {
    test(`recognises ${ref}: ${text.slice(0, 30)}…`, () => {
      const m = matcher.match(text);
      assert.ok(m, 'expected a match');
      assert.equal(m.verse.ref, ref);
    });
  }

  // The important direction: a false positive puts the wrong verse of the
  // Qur'an in front of the congregation.
  const ordinary = [
    'إخواني الكرام أريد أن أحدثكم اليوم عن الصبر في حياتنا',
    'الحمد لله نحمده ونستعينه ونستغفره ونتوب إليه',
    'وقد التقيت رجلا في الأسبوع الماضي يعمل بجد لإطعام أولاده',
    'الله',
    'إن الله',
  ];

  for (const text of ordinary) {
    test(`does not mistake prose for scripture: ${text.slice(0, 30)}`, () => {
      assert.equal(matcher.match(text), null);
    });
  }

  describe('partial quotations of long verses', () => {
    const kursi = new VerseMatcher([{
      ref: '2:255',
      ar: 'اللَّهُ لَا إِلَٰهَ إِلَّا هُوَ الْحَيُّ الْقَيُّومُ ۚ لَا تَأْخُذُهُ سِنَةٌ وَلَا نَوْمٌ ۚ لَّهُ مَا فِي السَّمَاوَاتِ وَمَا فِي الْأَرْضِ ۗ مَن ذَا الَّذِي يَشْفَعُ عِندَهُ إِلَّا بِإِذْنِهِ ۚ يَعْلَمُ مَا بَيْنَ أَيْدِيهِمْ وَمَا خَلْفَهُمْ',
      fr: '[FR]', en: '[EN]',
    }]);

    test('the opening of a long verse is recognised and flagged partial', () => {
      const m = kursi.match('الله لا إله إلا هو الحي القيوم لا تأخذه سنة ولا نوم');
      assert.ok(m);
      assert.equal(m.verse.ref, '2:255');
      assert.equal(m.partial, true);
    });

    test('prose sharing its vocabulary is not', () => {
      assert.equal(kursi.match('إن الله هو الحي القيوم الذي يرزق عباده في السماوات والأرض'), null);
    });
  });
});

describe('script alignment', () => {
  const khutbah = `الحمد لله نحمده ونستعينه ونستغفره. ونعوذ بالله من شرور أنفسنا.

إخواني الكرام، الصبر ضياء ينير قلب المؤمن في وقت الشدة. ومن صبر واحتسب وجد المخرج.

واعلموا أن ابتلاءات هذه الدنيا زائلة لا تدوم.`;

  const sources = segmentArabic(khutbah);
  const segments = sources.map((source, i) => ({ source, fr: `[FR ${i + 1}]`, en: `[EN ${i + 1}]` }));

  test('splits into display lines', () => assert.equal(sources.length, 5));

  test('follows the speaker through an ad-lib and a skipped line', () => {
    const aligner = new ScriptAligner(segments);
    const r1 = aligner.match('الحمد لله نحمده ونستعينه ونستغفره');
    assert.equal(r1.index, 0);
    const r2 = aligner.match('إخواني الكرام الصبر ضياء ينير قلب المؤمن في وقت الشدة');
    assert.equal(r2.index, 2);
    const adlib = aligner.match('ودعوني أروي لكم قصة رجل عرفته منذ سنوات طويلة');
    assert.equal(adlib.matched, false);
    const r3 = aligner.match('واعلموا أن ابتلاءات هذه الدنيا زائلة لا تدوم');
    assert.equal(r3.index, 4);
  });

  test('does not repeat a line spoken in two pieces', () => {
    const aligner = new ScriptAligner(segments);
    aligner.match('إخواني الكرام الصبر ضياء ينير');
    const again = aligner.match('قلب المؤمن في وقت الشدة الصبر ضياء');
    assert.equal(again.duplicate, true);
  });

  test('seek ignores a nonsense index', () => {
    const aligner = new ScriptAligner(segments);
    aligner.seek('abc');
    assert.equal(aligner.pointer, 0);
    aligner.seek(99);
    assert.equal(aligner.pointer, 4);
  });
});

describe('glossary', () => {
  beforeEach(() => loadGlossary({
    en: [{ from: 'alms', to: 'zakat' }],
    fr: [{ from: 'aumône légale', to: 'la zakat' }],
  }));

  test('replaces whole words', () => {
    assert.equal(applyGlossary('Give alms to the poor.', 'en'), 'Give zakat to the poor.');
    assert.equal(applyGlossary("Donnez l'aumône légale.", 'fr'), "Donnez l'la zakat.");
  });

  test('leaves longer words that contain the term alone', () => {
    assert.equal(applyGlossary('The Psalms speak of almsgiving.', 'en'), 'The Psalms speak of almsgiving.');
  });
});

describe('reading Claude replies', () => {
  test('plain JSON', () => {
    assert.deepEqual(parseClaudeReply('{"fr":"Bonjour","en":"Hello"}'), { fr: 'Bonjour', en: 'Hello' });
  });

  test('fenced JSON with prose around it', () => {
    assert.deepEqual(
      parseClaudeReply('Here you go:\n```json\n{"fr":"Bonjour","en":"Hello"}\n```'),
      { fr: 'Bonjour', en: 'Hello' }
    );
  });

  test('unusable reply throws instead of reaching the screen', () => {
    assert.throws(() => parseClaudeReply('Bonjour / Hello'));
    assert.throws(() => parseClaudeReply('{"fr": 1}'));
  });
});

describe('translation providers', () => {
  const env = { ...process.env };
  const realFetch = globalThis.fetch;
  // AbortSignal.timeout doesn't keep the process alive on its own (in the
  // server, the listening socket does), so hold the event loop open here.
  let keepAlive;

  beforeEach(() => {
    keepAlive = setInterval(() => {}, 1000);
    loadGlossary({ fr: [], en: [] });
    process.env.TRANSLATE_PROVIDER = 'claude';
    process.env.ANTHROPIC_API_KEY = 'test';
    process.env.DEEPL_API_KEY = 'test';
    delete process.env.GOOGLE_TRANSLATE_API_KEY;
    process.env.TRANSLATE_TIMEOUT_MS = '200';
  });

  afterEach(() => {
    clearInterval(keepAlive);
    globalThis.fetch = realFetch;
    process.env = { ...env };
  });

  const claudeReply = (fr, en) => ({
    ok: true,
    json: async () => ({ content: [{ type: 'text', text: JSON.stringify({ fr, en }) }] }),
  });

  // Behaves like fetch: rejects with the abort reason when the signal fires.
  const hang = (signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  });

  test('reports the provider that will actually be used', () => {
    delete process.env.ANTHROPIC_API_KEY;
    assert.equal(providerName(), 'deepl');
  });

  test('a hung provider times out and the next one takes over', async () => {
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('anthropic')) return hang(init.signal);
      const body = JSON.parse(init.body);
      return { ok: true, json: async () => ({ translations: body.text.map((t) => ({ text: `${body.target_lang}:${t}` })) }) };
    };

    const [out] = await translateMulti(['نص'], 'ar');
    assert.equal(out.by, 'deepl');
    assert.equal(out.fr, 'FR:نص');
    assert.equal(out.en, 'EN-US:نص');
  });

  test('an unreadable Claude reply falls back instead of showing raw text', async () => {
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('anthropic')) {
        return { ok: true, json: async () => ({ content: [{ type: 'text', text: 'Sorry, I cannot.' }] }) };
      }
      const body = JSON.parse(init.body);
      return { ok: true, json: async () => ({ translations: body.text.map(() => ({ text: 'ok' })) }) };
    };

    const [out] = await translateMulti(['نص'], 'ar');
    assert.equal(out.by, 'deepl');
  });

  test('batches keep their order even when replies arrive out of order', async () => {
    globalThis.fetch = async (url, init) => {
      const text = JSON.parse(init.body).messages[0].content.match(/<translate>\n(.*)\n<\/translate>/)[1];
      await new Promise((r) => setTimeout(r, text === 'a' ? 60 : 5));
      return claudeReply(`fr-${text}`, `en-${text}`);
    };

    const out = await translateMulti(['a', 'b', 'c'], 'ar');
    assert.deepEqual(out.map((o) => o.fr), ['fr-a', 'fr-b', 'fr-c']);
  });

  test('earlier lines are sent as context, not as text to translate', async () => {
    let sent;
    globalThis.fetch = async (url, init) => {
      sent = JSON.parse(init.body).messages[0].content;
      return claudeReply('x', 'y');
    };

    await translateMulti(['الجملة الحالية'], 'ar', { context: ['الجملة السابقة'] });
    assert.match(sent, /<context>\nالجملة السابقة\n<\/context>/);
    assert.match(sent, /<translate>\nالجملة الحالية\n<\/translate>/);
  });
});
