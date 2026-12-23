/**
 * Speech recognition transport.
 *
 * Real mode opens a websocket to Deepgram and forwards browser audio to it.
 * Mock mode fabricates transcripts on a timer so the display and alignment
 * can be tested end to end before anyone signs up for an API key.
 */

import WebSocket from 'ws';

const MOCK_LINES = [
  'الحمد لله نحمده ونستعينه ونستغفره',
  'يا أيها الذين آمنوا اتقوا الله حق تقاته ولا تموتن إلا وأنتم مسلمون',
  'أما بعد فإن خير الحديث كتاب الله وخير الهدي هدي محمد صلى الله عليه وسلم',
  'إخواني الكرام الصبر ضياء ينير قلب المؤمن في وقت الشدة',
  'قال تعالى يا أيها الذين آمنوا استعينوا بالصبر والصلاة إن الله مع الصابرين',
  'واعلموا أن ابتلاءات هذه الدنيا زائلة لا تدوم',
  'وتزودوا فإن خير الزاد التقوى',
];

// The console sends raw 16-bit PCM at this rate (see public/control.html).
// Raw PCM has no container header, which is what makes reconnecting possible:
// a WebM stream only carries its header in the first chunk, so a socket
// reopened mid-stream would receive audio Deepgram can't decode.
export const SAMPLE_RATE = 16000;

/**
 * Builds the Deepgram query string. The parameters here are the ones that
 * matter for a sermon specifically:
 *  - endpointing 400ms: a preacher pauses for effect. Too short and we cut
 *    sentences in half; too long and the screen lags behind.
 *  - interim_results: needed so the operator can see it's alive, even though
 *    the audience display only ever shows finalized text. Also required for
 *    UtteranceEnd, which the server uses to know a sentence is over.
 *  - keyterm: religious vocabulary the base model has never seen. For a
 *    khutbah this is where names of scholars, transliterated terms and
 *    formulaic phrases go.
 *
 * The `language` value is a Deepgram Arabic code. Nova-3 ships dialect
 * variants; "ar" is the general model and is the right default for a khutbah,
 * which is delivered largely in Modern Standard Arabic. If your speaker
 * drifts into a regional dialect for the informal portions, try the matching
 * regional code and compare on a real recording.
 */
function buildUrl({ language, keyterms = [] }) {
  const params = new URLSearchParams({
    model: process.env.DEEPGRAM_MODEL || 'nova-3',
    language,
    encoding: 'linear16',
    sample_rate: String(SAMPLE_RATE),
    channels: '1',
    interim_results: 'true',
    punctuate: 'true',
    smart_format: 'true',
    endpointing: '400',
    utterance_end_ms: '1200',
    filler_words: 'false',
  });

  // keyterm is repeated, not comma-joined. Cap at 100 per Deepgram's limit.
  // DEEPGRAM_WS_URL is only for pointing at a test server or a self-hosted
  // Deepgram; leave it unset normally.
  const url = new URL(`${process.env.DEEPGRAM_WS_URL || 'wss://api.deepgram.com/v1/listen'}?${params}`);
  for (const term of keyterms.slice(0, 100)) {
    url.searchParams.append('keyterm', term);
  }
  return url.toString();
}

// While the socket is reconnecting, hold on to recent audio so the words
// spoken during the gap are still transcribed once it's back. Ten seconds of
// 16 kHz mono 16-bit audio; anything older is dropped.
const MAX_PENDING_BYTES = SAMPLE_RATE * 2 * 10;

class DeepgramSession {
  constructor({ language, keyterms, onTranscript, onStatus }) {
    this.url = buildUrl({ language, keyterms });
    this.onTranscript = onTranscript;
    this.onStatus = onStatus;
    this.closed = false;
    this.attempt = 0;
    this.pending = [];
    this.pendingBytes = 0;
    this.connect();
  }

  connect() {
    if (this.closed) return;

    const ws = new WebSocket(this.url, {
      headers: { Authorization: `Token ${process.env.DEEPGRAM_API_KEY}` },
    });
    this.ws = ws;

    ws.on('open', () => {
      this.attempt = 0;
      this.onStatus({ state: 'listening', engine: 'deepgram' });

      for (const chunk of this.pending) ws.send(chunk);
      this.pending = [];
      this.pendingBytes = 0;

      // Deepgram closes idle sockets. A silent sermon pause can be long.
      clearInterval(this.keepAlive);
      this.keepAlive = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'KeepAlive' }));
      }, 8000);
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === 'UtteranceEnd') {
        this.onTranscript({ utteranceEnd: true });
        return;
      }
      if (msg.type !== 'Results') return;

      const alt = msg.channel?.alternatives?.[0];
      const text = (alt?.transcript || '').trim();
      if (!text) {
        // An empty final can still mark the end of speech.
        if (msg.speech_final) this.onTranscript({ utteranceEnd: true });
        return;
      }

      this.onTranscript({
        text,
        isFinal: Boolean(msg.is_final),
        speechFinal: Boolean(msg.speech_final),
        confidence: alt?.confidence ?? null,
      });
    });

    ws.on('unexpected-response', (req, res) => {
      const hint = res.statusCode === 401 ? ' — check DEEPGRAM_API_KEY' : '';
      this.onStatus({ state: 'error', message: `Deepgram refused the connection (${res.statusCode})${hint}` });
      ws.terminate();
    });

    ws.on('error', (err) => {
      this.onStatus({ state: 'error', message: err.message });
    });

    ws.on('close', () => {
      clearInterval(this.keepAlive);
      if (this.closed || ws !== this.ws) return;

      // Reconnect on our own: a dropped socket mid-sermon must not need
      // anyone to notice and press Start again.
      this.attempt += 1;
      const delay = Math.min(500 * 2 ** (this.attempt - 1), 8000);
      this.onStatus({ state: 'reconnecting', engine: 'deepgram', attempt: this.attempt });
      this.retryTimer = setTimeout(() => this.connect(), delay);
    });
  }

  send(chunk) {
    if (this.closed) return;
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(chunk);
      return;
    }
    this.pending.push(chunk);
    this.pendingBytes += chunk.length;
    while (this.pendingBytes > MAX_PENDING_BYTES && this.pending.length > 1) {
      this.pendingBytes -= this.pending.shift().length;
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.keepAlive);
    clearTimeout(this.retryTimer);
    if (this.ws?.readyState === WebSocket.OPEN) {
      // Deepgram answers CloseStream with whatever it was still working on and
      // then closes. Hanging up straight away would lose the last sentence.
      const { ws } = this;
      ws.send(JSON.stringify({ type: 'CloseStream' }));
      const giveUp = setTimeout(() => ws.terminate(), 5000);
      ws.once('close', () => clearTimeout(giveUp));
    } else {
      this.ws?.terminate();
    }
  }
}

class MockSession {
  constructor({ onTranscript, onStatus, scriptSegments }) {
    // If a script is loaded, replay that instead of the canned lines — it
    // makes alignment testing actually meaningful.
    this.lines =
      scriptSegments?.length > 0 ? scriptSegments.map((s) => s.source) : MOCK_LINES;

    this.i = 0;
    onStatus({ state: 'listening', engine: 'mock' });

    this.timer = setInterval(() => {
      const line = this.lines[this.i % this.lines.length];
      this.i += 1;
      onTranscript({ text: line, isFinal: true, speechFinal: true, confidence: 0.95 });
    }, 4500);
  }

  send() {}

  close() {
    clearInterval(this.timer);
  }
}

export function createAsrSession(options) {
  if (process.env.DEEPGRAM_API_KEY) return new DeepgramSession(options);
  console.warn('[asr] No DEEPGRAM_API_KEY — running in mock mode.');
  return new MockSession(options);
}

export function asrEngineName() {
  return process.env.DEEPGRAM_API_KEY ? 'deepgram' : 'mock';
}
