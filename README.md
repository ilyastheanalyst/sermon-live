# sermon-live

Live translation of the Friday khutbah from **Arabic into French and English**,
displayed on a screen. It never speaks; it only shows text.

People choose their own language on their phone. The projector shows both side
by side.

Two modes:

- **Live** — listens and translates as the imam speaks. Nothing to prepare.
- **Script** — you supply the khutbah in advance, it gets translated and
  proofread before Friday, and the app tracks where the speaker is. Falls back
  to live translation the moment he goes off script.

## What's in here

- The server and the web display, at the root. This is the whole app.
- `mobile/` — an optional Expo client for phones. Not needed: the web display
  installs to a phone's home screen on its own.

---

## Scripture is not machine translated

A khutbah quotes the Qur'an constantly, and generating a fresh machine
translation of scripture is both less accurate and not something this app
should be doing. The Qur'an Foundation makes the same point in their own API
docs: re-translating an already vetted translation introduces serious semantic
errors.

So the pipeline checks for scripture **before** it reaches any translator:

1. **Is it a Qur'anic quotation?** → serve the established translation
   (Hamidullah in French, Saheeh International in English), labelled on screen
   with its reference. Never machine translated, and not editable in the console.
2. **Is it on the prepared script?** → serve the rendering a human approved
   this week.
3. **Otherwise** → live machine translation into both languages.

The whole Qur'an (6,236 verses) ships in `config/quran.json` and is read from
disk at startup, so nothing is fetched during the sermon. A verse is found
inside a longer sentence too: the introduction and the explanation around it are
translated, the verse is not.

The audience can't check the Arabic, so the app never guesses. Many verses share
an opening ("O you who have believed, fear Allah" begins several). When the words
fit more than one, it waits up to four seconds for more. If none come, it
translates the words without claiming a verse, and the console says so.

---

## Run it now, with no API keys

```bash
npm install
cp .env.example .env
npm start
```

Open <http://localhost:3000/control.html>, sign in with `change-me`, press
**Start**. With no keys set the app runs in mock mode: it emits Arabic
transcripts on a timer so you can watch the whole pipeline — including verse
detection — before signing up for anything.

Open <http://localhost:3000/?lang=both> in another window to see the projector view.

Run the test suite, which needs no keys and no network:

```bash
npm test          # assertions; also runs on every push via GitHub Actions
npm run demo      # the same checks, printed in a readable walkthrough
```

It checks that Arabic spelling variants collapse to one form, that real
quotations are recognised, that ordinary sermon prose is *not* mistaken for
scripture, and that script alignment survives a speaker ad-libbing and skipping
ahead. It also checks that a hung translation provider times out and hands
over to the next one, that a garbled model reply never reaches the screen, and
that glossary terms only replace whole words.

## Then add the services

| Key | Where | Cost |
| --- | --- | --- |
| `DEEPGRAM_API_KEY` | [console.deepgram.com](https://console.deepgram.com) | $200 free credit, no card. A 30-minute khutbah is about 25¢. |
| `ANTHROPIC_API_KEY` | [console.anthropic.com](https://console.anthropic.com) | A few cents per khutbah on Haiku. |

**On translation provider:** set `TRANSLATE_PROVIDER=claude`. Arabic into
French and English at sermon register is precisely where generic machine
translation is weakest — it flattens homiletic register and renders Islamic
terminology into church vocabulary. An LLM with a register instruction handles
it better and returns both languages from one call. `deepl` and `google` are
supported if you'd rather; `none` passes the Arabic through untranslated, which
is useful for confirming recognition works before adding a second key.

**On Arabic recognition:** Deepgram added Nova-3 Arabic in January 2026 with
dialect variants, and reports roughly 40% lower word error rate than
competitors — though that benchmark is their own, and at least one competitor
publishes rankings that place them lower. Record ten minutes of your actual
imam and compare `ar`, `ar-MA`, and a second vendor before committing. Accent,
room, and microphone matter more than vendor marketing.

**Change `OPERATOR_PASSWORD`** before this touches a network. On Render (or
with `NODE_ENV=production`) the server refuses to start without one. The
password is sent in a header or the first websocket message, never in a URL,
and ten wrong guesses lock that address out for 15 minutes.

---

## Friday morning

1. **Plug in the audio.** A line out from the sound system's mixer into the
   laptop, not a microphone in the room. This affects accuracy more than
   anything else in this file. A room mic picks up echo off hard surfaces and
   roughly doubles the error rate.
2. Open the console, select that input, and watch the level meter while someone
   speaks. If it isn't moving, nothing downstream matters.
3. Choose the mode and press **Start**.
4. Put `/?lang=both` on the projector: two columns, or two rows with the
   button at the bottom (or `/?lang=both&view=rows`). Share the plain address for phones —
   each person picks French or English and their own text size, remembered on
   their device.

Keep the console open in front of you. It shows what the recogniser is hearing
in Arabic, so you can tell "the system is broken" apart from "he stopped
talking." Each line is tagged with how it was produced: gold for scripture from
the verse library, green for a matched script line, amber for off-script
fallback.

## Preparing a khutbah in advance

1. Paste the Arabic into the console, blank line between paragraphs.
2. Press **Split and translate**. Quotations are filled from the verse library
   and marked with a badge; everything else is machine translated once, now.
3. **Read it and fix what's wrong.** This review is the whole reason script
   mode exists. Verse lines are locked.
4. Friday, choose "Follow the prepared khutbah" and start.

If the tracker loses him, click a line number to jump it. It recovers by itself
after a few seconds, but the manual jump is faster.

## The Qur'an text

`node scripts/build-quran.js` downloads the text again and rebuilds
`config/quran.json`. You only need it to refresh the file. The Arabic is in modern
spelling on purpose: speech recognition doesn't write Uthmani spelling.

When only part of a long verse is quoted, the whole verse is shown. For parts
that are quoted often, add an entry to `config/excerpts.json` with the matching
part of the established translations, and only that part is shown.

## Tuning

| File | What it does |
| --- | --- |
| `config/quran.json` | The Qur'an with its established translations |
| `config/excerpts.json` | Often-quoted parts of long verses |
| `config/vocabulary.json` | Terms fed to the recogniser as context — scholars' names, formulaic phrases, transliterations. Cap 100. |
| `config/glossary.json` | Per-language find-and-replace after translation, for when the output is correct but conventionally wrong |

All three load at startup; restart after editing.

The verse matching limits are at the top of `lib/quran.js`. `ScriptAligner` in `lib/aligner.js` defaults to
`0.42` — lower it if the app keeps falling back to live translation while he is
clearly reading.
---

## Putting it on a phone

The display installs to the home screen as an app — its own icon, full screen,
no browser bars. No app store, no $99, no review.

**One-time setup.** From the project folder:

```bash
node scripts/make-icons.js
```

That draws the app icons. Run it once.

**Then you need an HTTPS address**, because browsers only allow home-screen
install over a secure connection. The quickest way, free and with no account:

```bash
brew install cloudflared
cloudflared tunnel --url http://localhost:3000
```

Leave `npm start` running in one terminal tab and that command in another. It
prints a public `https://....trycloudflare.com` address that works from any
phone, anywhere.

**On the phone:**

- **iPhone:** open the address in Safari — it must be Safari, Chrome on iOS
  can't do this — then tap Share and *Add to Home Screen*. The app prompts you.
- **Android:** open in Chrome and tap *Install* when it appears, or use the
  menu's *Add to Home screen*.

It then opens like any other app. Each person picks French, English or both,
and their choice and text size are remembered on their own device.

Over local wifi with no tunnel, the display still works at
`http://<laptop-ip>:3000` — people just can't install it to the home screen.
For a projector in the room, that's fine.

### What it does as an installed app

- Opens full screen with no browser chrome
- Keeps the screen awake through the khutbah
- Caches its shell, so it opens instantly and shows "Reconnecting" rather than
  a browser error page when the wifi drops
- Reconnects on its own when the network returns

The words themselves are never cached — they arrive live over the websocket.

### Changing the name or icon

The name under the home-screen icon comes from `short_name` in
`public/manifest.json`. Edit it, then bump `VERSION` at the top of
`public/sw.js` so phones that already installed it pick up the change.

For the icon, edit the colours or row lengths near the top of
`scripts/make-icons.js` and run it again.


---

## Running it without a laptop

Everything above needs a laptop on the wifi running `npm start`. To have it
just work — open it on a phone, anywhere, nothing else running — deploy it.

**Render's free tier** does this. Permanent HTTPS address, no card required.

1. Go to [dashboard.render.com](https://dashboard.render.com) and sign in with
   GitHub.
2. **New → Blueprint**, pick this repository. Render reads `render.yaml` and
   configures itself.
3. It asks for four values. Paste your keys:
   - `OPERATOR_PASSWORD` — pick something, this guards the console
   - `ANTHROPIC_API_KEY`
   - `DEEPGRAM_API_KEY`
   - `DEEPL_API_KEY` — optional, but a second provider means one failing
     doesn't put Arabic on the screen
4. Deploy. A few minutes later you have an address like
   `https://sermon-live.onrender.com`.

The keys live in Render's dashboard, never in the repo.

### What the free tier costs you

It sleeps after 15 minutes with no traffic and takes about a minute to wake.
For a weekly khutbah that's manageable: open the console ten minutes early,
wait out the wake, and the websocket traffic keeps it up for the rest of the
hour. The paid tier at $7/month removes the sleep entirely.

It also has no persistent disk, so the server forgets a prepared khutbah
whenever it restarts or sleeps. The console keeps its own copy in the
browser, including your edits, and sends it back automatically when it finds
the server empty — so prepare it on the laptop you'll use on Friday. (The
paid tier with a disk avoids relying on that.)

### Afterwards

The display is at your Render address, the console at
`<your-address>/control.html`. Share the display address with the congregation
— they can add it to their home screen as before, and now it works whether or
not your laptop is anywhere nearby.

One thing that does still need the laptop: the microphone. The console runs in
a browser on whatever machine is plugged into the mixer, and that machine
sends audio up to the server. Hosting moves the server, not the microphone.

---

## Things that will bite you

**Latency.** 2–4 seconds behind the speaker, and longer for the first line
after a pause. That's normal and readable.

**Flicker.** The audience display only ever shows finalised text. Interim
recognition results rewrite themselves constantly and are unreadable across a
hall; the console shows them so you can still see it's alive.

**Classical Arabic.** Recognisers are trained mostly on conversational speech.
The formal, heavily inflected register of a khutbah — and especially recited
Qur'an — is harder for them than everyday Arabic. This is the main reason the
verse library exists: recitation is where recognition is weakest and accuracy
matters most, so it's handled by matching rather than transcription.

**Code-switching.** If your imam moves between Arabic and French mid-sentence,
a monolingual Arabic model will drop the French. Deepgram has a multilingual
mode; test it against your recording before relying on it.

**Network loss.** Short drops recover on their own: the console reconnects
to the server and resumes sending audio, the server reconnects to Deepgram
and replays up to ten seconds of audio it held during the gap. A long outage
still means you go dark. Keep a phone hotspot ready. To run fully
offline, replace `lib/asr.js` with a local `faster-whisper` server — the
interface is small, roughly "call `onTranscript` with `{text, isFinal}`."

**One console at a time.** Only one console sends audio. If a second one
presses Start, the first is told it has been taken over and stops.

**Cost.** Streaming bills per minute of audio including silence. Press **Stop**
when the khutbah ends.

---

## Layout

```
mixer → browser (control) → ws → server ─┬→ Deepgram        Arabic speech → text
                                         ├→ verse matcher   scripture → canonical FR/EN
                                         ├→ script aligner  [script mode]
                                         ├→ Claude/DeepL    everything else → FR + EN
                                         └→ ws → every display
```

| File | Role |
| --- | --- |
| `server.js` | Session state, websockets, the routing decision above |
| `lib/quran.js` | Finds Qur'anic quotations in speech |
| `lib/arabic.js` | Arabic normalisation, segmentation |
| `lib/asr.js` | Deepgram streaming, plus the mock engine |
| `lib/translate.js` | Claude / DeepL / Google, both targets, glossary |
| `lib/aligner.js` | Script position tracking |
| `lib/similarity.js` | Word-overlap scoring for script tracking |
| `public/index.html` | The display |
| `public/control.html` | The operator console |
| `test/` | The test suite (`npm test`) |
| `scripts/test-pipeline.js` | Readable walkthrough of the same checks (`npm run demo`) |
| `scripts/make-icons.js` | Draws the home-screen icons |
| `public/manifest.json` | Home-screen name, icon and colours |
| `public/sw.js` | Offline shell and reconnect behaviour |
| `scripts/build-quran.js` | Rebuilds `config/quran.json` |

## On a real network

For one room, run it on the laptop and let phones reach it over the venue wifi
at `http://<laptop-ip>:3000` (`ipconfig getifaddr en0` on macOS, `hostname -I`
on Linux).

Beyond that, put it behind a reverse proxy with TLS. Browsers refuse microphone
access on plain `http://` for anything but `localhost`, so the operator console
will not work over an insecure connection from another machine.
