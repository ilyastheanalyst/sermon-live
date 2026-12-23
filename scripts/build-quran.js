/**
 * Builds config/quran.json: the whole Qur'an, with established translations.
 *
 *   node scripts/build-quran.js
 *
 *   Arabic  - standard modern spelling ("simple clean"). Not Uthmani: speech
 *             recognition writes modern spelling, and الصبرين / الصابرين would
 *             never match.
 *   French  - Muhammad Hamidullah
 *   English - Saheeh International
 *
 * The result is committed and read from disk at startup, so nothing is
 * fetched on a Friday. Run this only to refresh the text.
 */

import { writeFile } from 'node:fs/promises';

const API = 'https://api.alquran.cloud/v1/quran';
const OUT = new URL('../config/quran.json', import.meta.url);
const BASMALA = 'بسم الله الرحمن الرحيم';

async function edition(id) {
  const res = await fetch(`${API}/${id}`);
  if (!res.ok) throw new Error(`${id} -> ${res.status}`);
  const { data } = await res.json();
  const ayahs = data.surahs.flatMap((s) =>
    s.ayahs.map((a) => ({ surah: s.number, ayah: a.numberInSurah, text: a.text.replace(/\uFEFF/g, '').trim() })));
  if (ayahs.length !== 6236) throw new Error(`${id}: expected 6236 verses, got ${ayahs.length}`);
  return ayahs;
}

const [ar, fr, en] = await Promise.all(['quran-simple-clean', 'fr.hamidullah', 'en.sahih'].map(edition));

const rows = ar.map((a, i) => {
  for (const t of [fr[i], en[i]]) {
    if (t.surah !== a.surah || t.ayah !== a.ayah || !t.text) throw new Error(`Editions disagree at ${a.surah}:${a.ayah}`);
  }
  // This edition prefixes verse 1 of every surah with the basmala, which is
  // only a numbered verse in Al-Fatiha.
  let text = a.text;
  if (a.ayah === 1 && a.surah !== 1 && text.startsWith(`${BASMALA} `)) text = text.slice(BASMALA.length).trim();
  return [a.surah, a.ayah, text, fr[i].text, en[i].text];
});

await writeFile(OUT, `[\n${rows.map((r) => JSON.stringify(r)).join(',\n')}\n]\n`);
console.log(`config/quran.json: ${rows.length} verses.`);
