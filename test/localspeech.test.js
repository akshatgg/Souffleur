'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LocalSpeech } = require('../src/main/localspeech.js');

/** Stands in for bin/transcriber: same protocol, no model. */
function fakeHelper(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'souffleur-speech-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'transcriber');
  fs.writeFileSync(file, `#!${process.execPath}
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const clips = (fn) => { let b = Buffer.alloc(0); process.stdin.on('data', (d) => {
  b = Buffer.concat([b, d]);
  while (b.length >= 8 && b.length >= 8 + b.readUInt32LE(4)) {
    const n = b.readUInt32LE(4); fn(b.readUInt32LE(0), b.subarray(8, 8 + n)); b = b.subarray(8 + n);
  } }); process.stdin.on('end', () => process.exit(0)); };
${body}
`, { mode: 0o755 });
  const speech = new LocalSpeech({ bin: file, supported: true });
  t.after(() => speech.stop());
  return speech;
}

const skip = process.platform === 'win32' && 'the helper is macOS only';

test('clips go out and their text comes back, matched by id', { skip }, async (t) => {
  // Answers in reverse order, which only works if replies are matched by id.
  const s = fakeHelper(t, `say({ ready: true }); const held = [];
    clips((id, pcm) => { held.push({ id, text: pcm.length + ' bytes' });
      if (held.length === 2) held.reverse().forEach(say); });`);
  assert.strictEqual(await s.start(), true);
  assert.strictEqual(s.state, 'ready');
  assert.deepStrictEqual(
    await Promise.all([s.transcribe(Buffer.alloc(100)), s.transcribe(Buffer.alloc(200000))]),
    ['100 bytes', '200000 bytes']);
});

test('no model on this Mac is a state, not a failure', { skip }, async (t) => {
  const s = fakeHelper(t, "say({ error: 'The speech model is not on this Mac.' }); process.exitCode = 1;");
  assert.strictEqual(await s.start(), false);
  assert.strictEqual(s.state, 'missing');
});

test('a crash fails the clip in hand instead of hanging the call', { skip }, async (t) => {
  const s = fakeHelper(t, 'say({ ready: true }); clips(() => process.exit(9));');
  await s.start();
  await assert.rejects(s.transcribe(Buffer.alloc(100)), /stopped/);
  assert.notStrictEqual(s.state, 'ready');
  assert.strictEqual(await s.start(), true, 'and it can be started again');
});

test('a clip the engine cannot read fails on its own', { skip }, async (t) => {
  const s = fakeHelper(t, "say({ ready: true }); clips((id) => say({ id, error: 'bad audio' }));");
  await s.start();
  await assert.rejects(s.transcribe(Buffer.alloc(100)), /bad audio/);
  assert.strictEqual(s.state, 'ready');
});

test('downloading reports progress, then loads the model', { skip }, async (t) => {
  const s = fakeHelper(t, `if (process.argv.includes('--download')) {
    for (const progress of [0.5, 0.501, 0.9, 0.5]) say({ progress }); say({ done: true });
  } else { say({ ready: true }); clips(() => {}); }`);
  const seen = [];
  s.on('state', (x) => seen.push([x.state, x.progress]));
  assert.deepStrictEqual(await s.download(), { ok: true });
  assert.deepStrictEqual(seen.filter(([state]) => state === 'downloading').map(([, p]) => p), [0, 0.5, 0.9],
    'progress only moves forward, a percent at a time');
  assert.strictEqual(s.state, 'ready');
});

test('where it cannot run, it says so and starts nothing', async () => {
  const s = new LocalSpeech({ bin: '/nowhere/transcriber', supported: false });
  assert.strictEqual(await s.start(), false);
  assert.strictEqual(s.state, 'unsupported');
});
