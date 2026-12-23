import 'dotenv/config';
import express from 'express';
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { translateMulti, loadGlossary, providerName, translationState, configuredProviders } from './lib/translate.js';
import { ScriptAligner } from './lib/aligner.js';
import { segmentArabic } from './lib/arabic.js';
import { QuranMatcher } from './lib/quran.js';
import { createAsrSession, asrEngineName } from './lib/asr.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const CONFIG = path.join(__dirname, 'config');
const SCRIPT_PATH = path.join(CONFIG, 'script.json');

/* ------------------------------------------------------------------ *
 * Operator password
 *
 * On a deployed server a missing or default password means anyone who finds
 * the address can put text on the screen, so refuse to start. Locally the
 * default is kept so the app still runs straight after cloning.
 * ------------------------------------------------------------------ */

const DEFAULT_PASSWORD = 'change-me';
const deployed = Boolean(process.env.RENDER) || process.env.NODE_ENV === 'production';
const configuredPassword = process.env.OPERATOR_PASSWORD;

if (!configuredPassword || configuredPassword === DEFAULT_PASSWORD) {
  if (deployed) {
    console.error('\n  OPERATOR_PASSWORD is not set (or is still "change-me").');
    console.error('  Set it in the hosting dashboard. Refusing to start.\n');
    process.exit(1);
  }
  console.warn(`[auth] OPERATOR_PASSWORD not set — using "${DEFAULT_PASSWORD}". Fine locally, never on a network.`);
}

const OPERATOR_PASSWORD = configuredPassword || DEFAULT_PASSWORD;
const digest = (s) => createHash('sha256').update(String(s ?? '')).digest();
const PASSWORD_DIGEST = digest(OPERATOR_PASSWORD);

// Comparing fixed-length digests in constant time: how long the check takes
// says nothing about how much of a guess was right.
const passwordMatches = (given) => timingSafeEqual(digest(given), PASSWORD_DIGEST);

if (deployed && OPERATOR_PASSWORD.length < 12) {
  console.warn('[auth] OPERATOR_PASSWORD is short. Use at least 12 characters on a public address.');
}

// Guessing limit, per client address: 10 wrong passwords locks that address
// out for 15 minutes.
const MAX_FAILURES = 10;
const LOCKOUT_MS = 15 * 60 * 1000;
const failures = new Map(); // ip -> { count, until }

function clientIp(req) {
  // X-Forwarded-For is no use here: proxies append to it, so its first entry
  // is whatever the caller typed, and a guesser could look like a new person
  // every time. Cloudflare, which fronts Render and cloudflared tunnels, sets
  // CF-Connecting-IP itself. Believe it only when the request can have come
  // through there, never from a machine connecting directly.
  const peer = req.socket.remoteAddress || 'unknown';
  const local = /^(::1|(::ffff:)?127\.)/.test(peer);
  const viaCloudflare = req.headers['cf-connecting-ip'];
  if (viaCloudflare && (process.env.RENDER || local)) return String(viaCloudflare).trim();
  return peer;
}

function lockedOut(ip) {
  const f = failures.get(ip);
  if (!f) return false;
  if (f.until && f.until > Date.now()) return true;
  if (f.until) failures.delete(ip);
  return false;
}

/** Returns 'ok', 'wrong' or 'locked'. */
function checkPassword(ip, given) {
  if (lockedOut(ip)) return 'locked';
  if (passwordMatches(given)) {
    failures.delete(ip);
    return 'ok';
  }
  const f = failures.get(ip) || { count: 0, until: 0 };
  f.count += 1;
  if (f.count >= MAX_FAILURES) f.until = Date.now() + LOCKOUT_MS;
  failures.set(ip, f);
  console.warn(`[auth] wrong operator password from ${ip} (${f.count})`);
  return f.until ? 'locked' : 'wrong';
}

/* ------------------------------------------------------------------ *
 * HTTP setup
 * ------------------------------------------------------------------ */

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '4mb' }));

// The spec type for a web app manifest. Express would otherwise serve it as
// application/json, which most browsers accept but some install checks don't.
app.get('/manifest.json', (req, res) => {
  res.type('application/manifest+json');
  res.sendFile(path.join(__dirname, 'public', 'manifest.json'));
});

app.use(express.static(path.join(__dirname, 'public')));
const server = createServer(app);

/* ------------------------------------------------------------------ *
 * Config
 * ------------------------------------------------------------------ */

async function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    console.warn(`[config] ${path.basename(file)} unreadable: ${e.message}`);
    return fallback;
  }
}

const keyterms = await readJson(path.join(CONFIG, 'vocabulary.json'), []);
loadGlossary(await readJson(path.join(CONFIG, 'glossary.json'), { fr: [], en: [] }));
const savedScript = await readJson(SCRIPT_PATH, { segments: [] });

// Without the Qur'an every quotation would be machine translated, silently.
const quran = await readJson(path.join(CONFIG, 'quran.json'), []);
if (quran.length !== 6236) {
  console.error('\n  config/quran.json is missing or incomplete. Run: node scripts/build-quran.js\n');
  process.exit(1);
}
const matcher = new QuranMatcher(quran, await readJson(path.join(CONFIG, 'excerpts.json'), []));

async function saveScript() {
  await mkdir(CONFIG, { recursive: true });
  await writeFile(SCRIPT_PATH, JSON.stringify({ segments: session.segments }, null, 2));
}

/* ------------------------------------------------------------------ *
 * Session
 * ------------------------------------------------------------------ */

const session = {
  running: false,
  generation: 0,      // bumped on every start/stop so queued work from an old session is dropped
  mode: 'live',
  dialect: process.env.ARABIC_DIALECT || 'ar',
  asr: null,
  aligner: null,
  audioOwner: null,   // the one operator socket whose audio is forwarded
  segments: savedScript.segments || [],
  history: [],
  held: '',           // words that could still become one of several verses
  quran: null,        // where the last quotation stopped
  recentSource: [],   // last few Arabic lines, given to the translator as context
  stats: { lines: 0, verses: 0, matched: 0, fallback: 0 },
};

const HISTORY_LIMIT = 8;
const CONTEXT_LINES = 3;
const displays = new Set();
const operators = new Set();
let lineId = 0;

const send = (s, p) => { if (s.readyState === 1) s.send(JSON.stringify(p)); };
const toDisplays = (p) => { for (const s of displays) send(s, p); };
const toOperators = (p) => { for (const s of operators) send(s, p); };

let lastHealth = '';

function reportHealth() {
  const t = translationState();
  const key = JSON.stringify([t.activeProvider, t.lastError?.message]);
  if (key === lastHealth) return;
  lastHealth = key;
  toOperators({ type: 'health', ...t, providers: configuredProviders() });
}

function emitLine(line) {
  session.history.push(line);
  if (session.history.length > HISTORY_LIMIT) session.history.shift();
  session.stats.lines += 1;
  toDisplays({ type: 'line', ...line });
  toOperators({ type: 'line', ...line });
  reportHealth();
}

function rememberSource(text) {
  session.recentSource.push(text);
  if (session.recentSource.length > CONTEXT_LINES) session.recentSource.shift();
}

function status() {
  return {
    type: 'status',
    running: session.running,
    mode: session.mode,
    dialect: session.dialect,
    engine: asrEngineName(),
    translator: providerName(),
    verseCount: matcher.size,
    providers: configuredProviders(),
    translation: translationState(),
    segmentCount: session.segments.length,
    stats: session.stats,
  };
}

/* ------------------------------------------------------------------ *
 * The pipeline
 *
 * Order matters and is the heart of this application:
 *   1. Is it scripture?  -> canonical translation, never machine translated
 *   2. Is it on script?  -> the rendering a human approved this week
 *   3. Otherwise         -> live machine translation into both languages
 * ------------------------------------------------------------------ */

async function handleUtterance(incoming, generation, final) {
  // Every await below is followed by this check: a line translated for a
  // session that has since been stopped must not appear on the new one.
  const stale = () => generation !== session.generation;

  clearTimeout(heldTimer);
  const text = [session.held, incoming].filter(Boolean).join(' ');
  session.held = '';
  if (!text) return;

  // 1. Scripture. One utterance can hold an introduction, a verse and the
  // start of the explanation; each part is shown on its own, in order.
  const { pieces, hold, last } = matcher.analyse(text, { final: final || !session.running, last: session.quran });
  session.quran = last;
  if (hold) {
    // Fits several verses so far. Give the speaker a moment to finish.
    session.held = hold;
    heldTimer = setTimeout(() => enqueue('', true), HOLD_MS);
  }

  for (const piece of pieces) {
    if (piece.type === 'verse') showVerses(piece);
    else await showSpeech(piece, stale);
    if (stale()) return;
  }
}

const HOLD_MS = 4000;
let heldTimer = null;

function showVerses(piece) {
  rememberSource(piece.text);
  for (const v of piece.verses) {
    session.stats.verses += 1;
    emitLine({
      id: (lineId += 1),
      ar: v.ar,
      fr: v.fr,
      en: v.en,
      ref: v.ref,
      origin: 'verse',
      partial: v.partial,
      score: Number(piece.score.toFixed(2)),
    });
  }
  // Keep the script position moving through quotations too.
  if (session.mode === 'script' && session.aligner?.match(piece.text).matched) {
    toOperators({ type: 'pointer', index: session.aligner.lastEmitted, progress: session.aligner.progress });
  }
}

async function showSpeech({ text, uncertain }, stale) {
  // 2. Prepared script
  let score;
  if (session.mode === 'script' && session.aligner) {
    const result = session.aligner.match(text);
    if (result.matched && result.duplicate) return;

    if (result.matched) {
      session.stats.matched += 1;
      rememberSource(text);
      emitLine({
        id: (lineId += 1),
        ar: result.segment.source,
        fr: result.segment.fr,
        en: result.segment.en,
        ref: result.segment.ref,
        origin: result.segment.isVerse ? 'verse' : 'script',
        score: Number(result.score.toFixed(2)),
      });
      toOperators({ type: 'pointer', index: result.index, progress: session.aligner.progress });
      return;
    }
    session.stats.fallback += 1;
    score = Number(result.score.toFixed(2));
  }

  // 3. Live
  const context = [...session.recentSource];
  rememberSource(text);
  const [out] = await translateMulti([text], 'ar', { context });
  if (stale()) return;
  emitLine({
    id: (lineId += 1),
    ar: text,
    fr: out.fr,
    en: out.en,
    origin: score === undefined ? 'live' : 'live-fallback',
    degraded: out.degraded,
    uncertain,
    score,
  });
}

/*
 * Utterances are handled strictly one after another. Translation takes a
 * variable time, and handling them concurrently let a slow first sentence
 * land on screen after a quick second one.
 */
let pipeline = Promise.resolve();

function enqueue(text, final = false) {
  const generation = session.generation;
  pipeline = pipeline
    .then(() => (generation === session.generation ? handleUtterance(text, generation, final) : null))
    .catch((e) => console.error('[pipeline]', e));
}

/*
 * Deepgram finalises text in short pieces, often mid-sentence. Translating
 * each piece on its own loses the sentence's meaning, so pieces are gathered
 * until the speaker pauses (speech_final / UtteranceEnd). Two limits keep the
 * screen from falling behind a speaker who never pauses: a length cap and a
 * time cap.
 */
const UTTERANCE_MAX_CHARS = 180;
const UTTERANCE_MAX_MS = 3500;
const utterance = { parts: [], timer: null };

function flushUtterance() {
  clearTimeout(utterance.timer);
  utterance.timer = null;
  const text = utterance.parts.join(' ').trim();
  utterance.parts = [];
  if (text) enqueue(text);
}

function resetUtterance() {
  clearTimeout(utterance.timer);
  utterance.timer = null;
  utterance.parts = [];
}

function onTranscript(t) {
  if (t.utteranceEnd) {
    flushUtterance();
    return;
  }

  if (!t.isFinal) {
    toOperators({ type: 'partial', text: t.text });
    return;
  }

  toOperators({ type: 'heard', text: t.text, confidence: t.confidence });

  utterance.parts.push(t.text);
  if (!utterance.timer) utterance.timer = setTimeout(flushUtterance, UTTERANCE_MAX_MS);

  const length = utterance.parts.reduce((n, p) => n + p.length + 1, 0);
  if (t.speechFinal || length >= UTTERANCE_MAX_CHARS) flushUtterance();
}

/* ------------------------------------------------------------------ *
 * Session control
 * ------------------------------------------------------------------ */

function setAudioOwner(ws) {
  const previous = session.audioOwner;
  session.audioOwner = ws;
  if (previous && previous !== ws) {
    // Only one console may feed audio. Interleaving two streams sends
    // Deepgram noise, so the older one is told to stop.
    send(previous, { type: 'audio-released', reason: 'Another console took over the audio.' });
  }
}

function startSession(ws, opts = {}) {
  if (session.running) stopSession();

  session.generation += 1;
  session.mode = opts.mode === 'script' ? 'script' : 'live';
  session.dialect = typeof opts.dialect === 'string' && opts.dialect ? opts.dialect : session.dialect;
  session.history = [];
  session.recentSource = [];
  session.held = '';
  session.quran = null;
  clearTimeout(heldTimer);
  session.stats = { lines: 0, verses: 0, matched: 0, fallback: 0 };
  resetUtterance();

  session.running = true;
  session.aligner = session.mode === 'script' ? new ScriptAligner(session.segments) : null;

  const generation = session.generation;
  session.asr = createAsrSession({
    language: session.dialect,
    keyterms,
    scriptSegments: session.segments,
    // Results still arriving from a replaced session belong to nobody.
    onTranscript: (t) => { if (generation === session.generation) onTranscript(t); },
    onStatus: (s) => {
      if (generation !== session.generation || !session.running) return;
      toOperators({ type: 'engine', ...s });
      toDisplays({ type: 'connection', ok: s.state === 'listening' });
    },
  });

  setAudioOwner(ws);
  toDisplays({ type: 'session', running: true });
  toOperators(status());
}

// Stopping ends the listening, not the sentence: words already heard are still
// translated and shown. Only a new start discards what is left (generation).
function stopSession() {
  if (session.asr) session.asr.close();
  session.asr = null;
  session.audioOwner = null;
  session.running = false;
  flushUtterance();
  enqueue('', true);
  toDisplays({ type: 'session', running: false });
  toOperators(status());
}

/* ------------------------------------------------------------------ *
 * HTTP
 * ------------------------------------------------------------------ */

// The password travels in a header only. A query string ends up in server
// and proxy logs.
function requireOperator(req, res, next) {
  const result = checkPassword(clientIp(req), req.get('x-operator-password'));
  if (result === 'ok') return next();
  if (result === 'locked') return res.status(429).json({ error: 'Too many wrong passwords. Try again in 15 minutes.' });
  return res.status(401).json({ error: 'Wrong password.' });
}

// The prepared khutbah may be unpublished, so reading it needs the password too.
app.get('/api/script', requireOperator, (req, res) => res.json({ segments: session.segments }));

app.get('/api/verses', (req, res) => res.json({ count: matcher.size }));

/**
 * Scripture inside a script is resolved the same way it is live: matched
 * against the verse library, never sent to a translator and never taken
 * from what a client sends.
 *
 * A line can mix a quotation with ordinary words, so it may become several.
 */
function splitLine(source) {
  return matcher.analyse(source).pieces.map((p) => (p.type === 'verse' ? verseLine(p) : { source: p.text, fr: '', en: '', isVerse: false }));
}

function verseLine({ text, verses }) {
  const refs = verses.map((v) => v.ref);
  return {
    source: text,
    fr: verses.map((v) => v.fr).join(' '),
    en: verses.map((v) => v.en).join(' '),
    ref: refs.length > 1 ? `${refs[0]}-${refs[refs.length - 1].split(':')[1]}` : refs[0],
    isVerse: true,
  };
}

function resolveVerse(source) {
  const { pieces } = matcher.analyse(source);
  return pieces.length === 1 && pieces[0].type === 'verse' ? verseLine(pieces[0]) : null;
}

app.post('/api/script', requireOperator, async (req, res) => {
  const { text } = req.body || {};
  if (typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'Paste the khutbah text first.' });
  }

  try {
    const sources = segmentArabic(text);
    const segments = sources.flatMap(splitLine);
    const needsTranslation = segments
      .map((s, index) => ({ index, source: s.source, isVerse: s.isVerse }))
      .filter((s) => !s.isVerse);

    const translated = await translateMulti(needsTranslation.map((n) => n.source), 'ar');
    // With a provider set up, untranslated lines mean it failed. Saving them
    // would put Arabic in the French and English columns and call it done.
    if (configuredProviders().length && translated.some((t) => t.degraded)) {
      const { lastError } = translationState();
      return res.status(502).json({ error: `Not translated, nothing was saved. ${lastError?.message || ''}. ${lastError?.hint || ''}` });
    }
    needsTranslation.forEach((n, i) => {
      segments[n.index].fr = translated[i]?.fr || '';
      segments[n.index].en = translated[i]?.en || '';
    });

    session.segments = segments;
    await saveScript();
    res.json({ segments });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Restore a script the console kept a copy of. Hosts without a persistent
 * disk (Render's free tier) wipe config/script.json on every restart, so the
 * console re-sends its copy when it finds the server empty. Translations
 * are taken as sent (they're the operator's reviewed text); verse lines are
 * re-resolved from the library.
 */
app.put('/api/script', requireOperator, async (req, res) => {
  const list = req.body?.segments;
  if (!Array.isArray(list) || list.length === 0 || list.length > 2000) {
    return res.status(400).json({ error: 'Expected a non-empty list of script lines.' });
  }

  const segments = [];
  for (const s of list) {
    if (typeof s?.source !== 'string' || !s.source.trim()) {
      return res.status(400).json({ error: 'Every line needs its Arabic source text.' });
    }
    segments.push(
      resolveVerse(s.source) || {
        source: s.source,
        fr: typeof s.fr === 'string' ? s.fr : '',
        en: typeof s.en === 'string' ? s.en : '',
        isVerse: false,
      }
    );
  }

  session.segments = segments;
  await saveScript();
  toOperators(status());
  res.json({ segments });
});

app.put('/api/script/:index', requireOperator, async (req, res) => {
  const i = Number(req.params.index);
  const seg = Number.isInteger(i) ? session.segments[i] : undefined;
  if (!seg) return res.status(404).json({ error: 'No such line.' });

  if (seg.isVerse) {
    return res.status(409).json({
      error: 'This line is a Qur\'anic quotation, shown in its established translation. It can\'t be edited.',
    });
  }

  if (typeof req.body?.fr === 'string') seg.fr = req.body.fr;
  if (typeof req.body?.en === 'string') seg.en = req.body.en;

  await saveScript();
  res.json({ ok: true });
});

app.get('/api/health', (req, res) =>
  res.json({
    ok: true,
    engine: asrEngineName(),
    translator: providerName(),
    verses: matcher.size,
    running: session.running,
    displays: displays.size,
  })
);

/* ------------------------------------------------------------------ *
 * WebSockets
 * ------------------------------------------------------------------ */

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
const AUTH_TIMEOUT_MS = 5000;

server.on('upgrade', (req, socket, head) => {
  // Without a listener, a connection reset during the handshake is thrown.
  socket.on('error', () => socket.destroy());

  // Both parts come from the caller. new URL() throws on a malformed one, and
  // an exception here would take the whole server down.
  const pathname = String(req.url).split('?')[0];

  if (pathname === '/ws/display') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      displays.add(ws);
      send(ws, { type: 'hello', running: session.running, history: session.history });
      ws.on('close', () => displays.delete(ws));
      ws.on('error', () => displays.delete(ws));
    });
    return;
  }

  if (pathname === '/ws/control') {
    const ip = clientIp(req);
    if (lockedOut(ip)) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => awaitAuth(ws, ip));
    return;
  }

  socket.destroy();
});

/**
 * The control socket's first message must be {action: "auth", password}.
 * Until then it receives nothing and can do nothing.
 */
function awaitAuth(ws, ip) {
  const timer = setTimeout(() => ws.close(4001, 'auth timeout'), AUTH_TIMEOUT_MS);

  ws.once('message', (data, isBinary) => {
    clearTimeout(timer);
    let msg = null;
    if (!isBinary) {
      try { msg = JSON.parse(data.toString()); } catch { /* ignore */ }
    }

    const result = msg?.action === 'auth' ? checkPassword(ip, msg.password) : 'wrong';
    if (result !== 'ok') {
      send(ws, { type: 'auth', ok: false, locked: result === 'locked' });
      ws.close(4001, 'unauthorized');
      return;
    }

    send(ws, { type: 'auth', ok: true });
    attachOperator(ws);
  });

  ws.on('error', () => clearTimeout(timer));
}

function attachOperator(ws) {
  operators.add(ws);
  send(ws, status());

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      if (session.asr && session.audioOwner === ws) session.asr.send(data);
      return;
    }

    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }

    switch (msg.action) {
      case 'start': startSession(ws, msg); break;
      case 'stop': stopSession(); break;

      // A console that reconnected mid-session picks the audio back up.
      case 'resume-audio':
        if (session.running) {
          setAudioOwner(ws);
          send(ws, { type: 'audio-resumed' });
        } else {
          send(ws, { type: 'audio-released', reason: 'The session is no longer running.' });
        }
        break;

      case 'seek':
        if (session.aligner) {
          session.aligner.seek(msg.index);
          toOperators({ type: 'pointer', index: session.aligner.pointer, progress: session.aligner.progress });
        }
        break;
      case 'push': {
        const fr = typeof msg.fr === 'string' ? msg.fr : '';
        const en = typeof msg.en === 'string' ? msg.en : '';
        if (fr || en) emitLine({ id: (lineId += 1), ar: '', fr, en, origin: 'manual' });
        break;
      }
      case 'clear':
        session.history = [];
        toDisplays({ type: 'clear' });
        break;
    }
  });

  const detach = () => {
    operators.delete(ws);
    if (session.audioOwner === ws) session.audioOwner = null;
  };
  ws.on('close', detach);
  ws.on('error', detach);
}

server.listen(PORT, () => {
  console.log(`\n  sermon-live  →  http://localhost:${PORT}`);
  console.log(`  display   /            (viewer picks French, English, or both)`);
  console.log(`  operator  /control.html`);
  console.log(`  speech: ${asrEngineName()}   translation: ${providerName()}   verses: ${matcher.size}\n`);
});
