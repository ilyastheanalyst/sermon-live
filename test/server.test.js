/** Runs the real server against a stand-in for Deepgram. */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

const PASSWORD = 'a-long-test-password';
const root = fileURLToPath(new URL('..', import.meta.url));
let port, server, deepgram, onClose = () => {}, dgSocket;

const freePort = async () => {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port: p } = s.address();
  s.close();
  await once(s, 'close');
  return p;
};
const result = (text) => JSON.stringify({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: text }] } });

before(async () => {
  deepgram = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(deepgram, 'listening');
  deepgram.on('connection', (ws) => {
    dgSocket = ws;
    ws.on('message', (d, bin) => { if (!bin && JSON.parse(d).type === 'CloseStream') onClose(ws); });
  });
  port = await freePort();
  server = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), OPERATOR_PASSWORD: PASSWORD, RENDER: '', NODE_ENV: '', TRANSLATE_PROVIDER: 'none',
      DEEPGRAM_API_KEY: 'test', DEEPGRAM_WS_URL: `ws://127.0.0.1:${deepgram.address().port}` },
  });
  await new Promise((ok, no) => {
    server.stdout.on('data', (d) => { if (String(d).includes('operator')) ok(); });
    server.on('exit', () => no(new Error('server did not start')));
  });
});
after(() => { server.kill(); for (const c of deepgram.clients) c.terminate(); deepgram.close(); });

async function open(path) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  const seen = [];
  ws.on('message', (d) => seen.push(JSON.parse(d)));
  await once(ws, 'open');
  const until = async (f, ms = 7000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      const hit = seen.find(f);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`never arrived; saw ${JSON.stringify(seen).slice(0, 600)}`);
  };
  return { ws, seen, until, send: (p) => ws.send(JSON.stringify(p)) };
}

describe('server', () => {
  test('malformed requests do not take it down', async () => {
    for (const [target, host] of [['//', 'x'], ['/ws/display', 'a b:c'], ['http://', '[']]) {
      const c = net.connect(port, '127.0.0.1');
      c.on('error', () => {});
      c.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
      await new Promise((r) => setTimeout(r, 100));
      c.destroy();
    }
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
    assert.equal(server.exitCode, null);
  });

  test('holds an ambiguous opening, then shows the right verse', async () => {
    const display = await open('/ws/display');
    const op = await open('/ws/control');
    op.send({ action: 'auth', password: PASSWORD });
    await op.until((m) => m.type === 'status');
    op.send({ action: 'start', mode: 'live' });
    await op.until((m) => m.type === 'engine' && m.state === 'listening');

    dgSocket.send(result('يا أيها الذين آمنوا اتقوا الله'));
    await op.until((m) => m.type === 'heard');
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!display.seen.some((m) => m.type === 'line'), 'nothing is shown yet');
    dgSocket.send(result('وكونوا مع الصادقين'));
    assert.equal((await display.until((m) => m.type === 'line')).ref, '9:119');

    // Stop: Deepgram's last words arrive after the button is pressed.
    onClose = (ws) => { ws.send(result('جزاكم الله خيرا على حسن استماعكم')); ws.close(); };
    op.send({ action: 'stop' });
    await display.until((m) => m.type === 'line' && m.ar.startsWith('جزاكم'));
    assert.ok(display.seen.some((m) => m.type === 'session' && !m.running));
    op.ws.close(); display.ws.close();
  });

  // Last: it locks this machine's address out.
  test('a made-up X-Forwarded-For does not reset the password limit', async () => {
    let status;
    for (let i = 0; i < 11; i += 1) {
      const res = await fetch(`http://127.0.0.1:${port}/api/script`, { headers: { 'x-operator-password': 'wrong', 'x-forwarded-for': `10.0.0.${i}` } });
      status = res.status;
    }
    assert.equal(status, 429);
  });
});
