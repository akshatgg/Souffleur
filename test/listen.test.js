'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Listener, Segmenter, toWav, frameRms, SILENCE_RMS } = require('../src/main/listen.js');

/** Build one AudioTap frame around a PCM payload. */
function frame(source, pcm) {
  const head = Buffer.alloc(8);
  head[0] = 0x56; head[1] = 0x41; head[2] = source; head[3] = 0;
  head.writeUInt32LE(pcm.length, 4);
  return Buffer.concat([head, pcm]);
}

/** `ms` of a loud tone, as s16le. */
function tone(ms, amplitude = 0.5) {
  const n = Math.round(16000 * ms / 1000);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 4) * amplitude * 32767), i * 2);
  return b;
}

/** `ms` of digital silence. */
function quiet(ms) {
  return Buffer.alloc(Math.round(16000 * ms / 1000) * 2);
}

/** A Listener whose transcription step just records what it was handed. */
function harness() {
  const got = [];
  const l = new Listener(async (wav) => {
    got.push(wav);
    return 'transcribed';
  });
  const lines = [];
  l.on('transcript', (e) => lines.push(e));
  return { l, got, lines };
}

test('WAV header describes the payload exactly', () => {
  const pcm = quiet(1000);
  const w = toWav(pcm);
  assert.strictEqual(w.length, 44 + pcm.length);
  assert.strictEqual(w.toString('ascii', 0, 4), 'RIFF');
  assert.strictEqual(w.toString('ascii', 8, 12), 'WAVE');
  assert.strictEqual(w.readUInt32LE(4), 36 + pcm.length);  // RIFF size
  assert.strictEqual(w.readUInt32LE(40), pcm.length);      // data size
  assert.strictEqual(w.readUInt32LE(24), 16000);           // sample rate
  assert.strictEqual(w.readUInt16LE(22), 1);               // mono
  assert.strictEqual(w.readUInt16LE(34), 16);              // bit depth
});

test('the silence gate separates speech from silence', () => {
  assert.ok(frameRms(quiet(100)) < SILENCE_RMS, 'silence must read as silent');
  assert.ok(frameRms(tone(100)) > SILENCE_RMS, 'a tone must read as speech');
});

test('speech followed by a pause produces one utterance', () => {
  const out = [];
  const seg = new Segmenter('them', (pcm, ms) => out.push(ms));
  seg.push(tone(1500));
  seg.push(quiet(900));         // longer than the 700ms hangover
  assert.strictEqual(out.length, 1);
  assert.ok(out[0] >= 1400, `expected ~1500ms of speech, got ${out[0]}`);
});

test('a burst too short to be speech is discarded', () => {
  const out = [];
  const seg = new Segmenter('them', (pcm, ms) => out.push(ms));
  seg.push(tone(300));          // below the 900ms floor
  seg.push(quiet(900));
  assert.strictEqual(out.length, 0);
});

test('pure silence never triggers a transcription request', () => {
  const out = [];
  const seg = new Segmenter('them', (pcm, ms) => out.push(ms));
  seg.push(quiet(5000));
  assert.strictEqual(out.length, 0, 'silence must not cost an API call');
});

test('framed audio reaches the right source', () => {
  const { l, lines } = harness();
  l.ingest(frame(0, tone(1500)));
  l.ingest(frame(0, quiet(900)));
  return new Promise((resolve) => setImmediate(() => {
    assert.strictEqual(lines.length, 1);
    assert.strictEqual(lines[0].who, 'them');
    resolve();
  }));
});

test('mic frames are labelled as you, separately from them', () => {
  const { l, lines } = harness();
  l.ingest(frame(1, tone(1500)));
  l.ingest(frame(1, quiet(900)));
  return new Promise((resolve) => setImmediate(() => {
    assert.strictEqual(lines.length, 1);
    assert.strictEqual(lines[0].who, 'you');
    resolve();
  }));
});

test('a frame split across two reads is reassembled', () => {
  const { l, lines } = harness();
  const f = Buffer.concat([frame(0, tone(1500)), frame(0, quiet(900))]);
  const cut = Math.floor(f.length / 3);
  l.ingest(f.subarray(0, cut));
  l.ingest(f.subarray(cut));
  return new Promise((resolve) => setImmediate(() => {
    assert.strictEqual(lines.length, 1, 'a split frame must not be lost');
    resolve();
  }));
});

test('garbage in the stream resynchronises instead of poisoning audio', () => {
  const { l, lines } = harness();
  l.ingest(Buffer.from([1, 2, 3, 4, 5]));            // junk, no magic
  l.ingest(frame(0, tone(1500)));
  l.ingest(frame(0, quiet(900)));
  return new Promise((resolve) => setImmediate(() => {
    assert.strictEqual(lines.length, 1, 'should recover and still emit the utterance');
    resolve();
  }));
});

/* ----------------------- the Windows capture path ------------------------ */

// On Windows the renderer captures system audio through Chromium and hands PCM
// to the main process, instead of a helper writing framed bytes to stdout.
// These check that the second path lands in the same segmenter and produces the
// same transcript, since it cannot be exercised on this machine.

test('renderer PCM produces a transcript through the same pipeline', () => {
  const { l, lines } = harness();
  l.startExternal();
  l.pushExternal(tone(1500));
  l.pushExternal(quiet(900));
  return new Promise((resolve) => setImmediate(() => {
    assert.strictEqual(lines.length, 1, 'renderer audio should transcribe like helper audio');
    assert.strictEqual(lines[0].who, 'them');
    l.stop();
    resolve();
  }));
});

test('renderer PCM is ignored until listening starts', () => {
  const { l, lines } = harness();
  l.pushExternal(tone(1500));        // no startExternal()
  l.pushExternal(quiet(900));
  return new Promise((resolve) => setImmediate(() => {
    assert.strictEqual(lines.length, 0, 'audio arriving while stopped must be dropped');
    l.stop();
    resolve();
  }));
});

test('silence from the renderer costs no API call', () => {
  const { l, got } = harness();
  l.startExternal();
  l.pushExternal(quiet(5000));
  return new Promise((resolve) => setImmediate(() => {
    assert.strictEqual(got.length, 0);
    l.stop();
    resolve();
  }));
});

test('stopping and restarting external capture clears stale audio', () => {
  const { l, lines } = harness();
  l.startExternal();
  l.pushExternal(tone(400));         // half an utterance
  l.stop();
  l.startExternal();
  l.pushExternal(tone(1500));
  l.pushExternal(quiet(900));
  return new Promise((resolve) => setImmediate(() => {
    assert.strictEqual(lines.length, 1, 'the fragment from before the stop must not be prepended');
    l.stop();
    resolve();
  }));
});

/* ------------------------------ live preview ------------------------------ */

// With speech recognised on this Mac there is no request to pay for, so what is
// being said is shown while it is being said. Before this, a question asked
// without a 700ms pause showed nothing for up to 20 seconds.

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A Listener whose engine reports how many ms of audio it was given. */
function liveHarness(live = true) {
  const hear = async (wav) => `${Math.round((wav.length - 44) / 32)}ms`;
  const l = new Listener(hear, { live: () => (live ? hear : null) });
  const events = [];
  l.on('partial', (e) => events.push(['partial', e.who, e.text]));
  l.on('transcript', (e) => events.push(['final', e.who, e.text]));
  return { l, events };
}

test('words appear while someone is still talking', async () => {
  const { l, events } = liveHarness();
  for (let i = 0; i < 3; i++) { l.ingest(frame(0, tone(1000))); await settle(); }
  assert.ok(events.length >= 2, `expected previews during 3s of speech, got ${events.length}`);
  assert.ok(events.every(([kind, who]) => kind === 'partial' && who === 'them'));
});

test('nothing is previewed when transcribing costs a request', async () => {
  const { l, events } = liveHarness(false);
  for (let i = 0; i < 3; i++) { l.ingest(frame(0, tone(1000))); await settle(); }
  assert.deepStrictEqual(events, []);
});

test('a sound too short to be speech is never previewed', async () => {
  const { l, events } = liveHarness();
  l.ingest(frame(0, tone(200)));
  l.ingest(frame(0, quiet(900)));
  await settle();
  assert.deepStrictEqual(events, [], 'a preview of a dropped clip would never be cleared');
});

test('a preview that comes back late does not follow the finished line', async () => {
  let release;
  const slow = () => new Promise((resolve) => { release = () => resolve('early'); });
  const l = new Listener(async () => 'whole line', { live: () => slow });
  const events = [];
  l.on('partial', (e) => events.push(e.text));
  l.on('transcript', (e) => events.push(e.text));
  l.ingest(frame(0, tone(1500)));
  l.ingest(frame(0, quiet(900)));
  await settle();
  release();
  await settle();
  assert.deepStrictEqual(events, ['whole line']);
});

test('finish hands over what was said without waiting for the pause', async () => {
  const { l, events } = liveHarness();
  l.ingest(frame(0, tone(1500)));
  await l.finish();
  assert.deepStrictEqual(events.at(-1), ['final', 'them', '1500ms']);
});

test('a short question is heard on this Mac, and still filtered online', async () => {
  // "Why?" is about 400ms. Online, a clip that short is not worth a request.
  for (const [live, expected] of [[true, 1], [false, 0]]) {
    const { l, events } = liveHarness(live);
    l.ingest(frame(0, tone(400)));
    l.ingest(frame(0, quiet(900)));
    await settle();
    assert.strictEqual(events.filter(([kind]) => kind === 'final').length, expected, `live=${live}`);
  }
});

test('the last word shows at once, not after the pause that ends the line', async () => {
  const { l, events } = liveHarness();
  l.ingest(frame(0, tone(600)));
  await settle();
  l.ingest(frame(0, tone(200)));     // too little for a scheduled preview
  await settle();
  assert.strictEqual(events.length, 1);
  l.ingest(frame(0, quiet(200)));
  await settle();
  assert.deepStrictEqual(events.at(-1), ['partial', 'them', '1000ms']);
});

test('a preview that turns out to be noise is taken back', async () => {
  const l = new Listener(async () => '', { live: () => async () => 'Yeah.' });
  const events = [];
  l.on('partial', (e) => events.push(e.text));
  l.on('transcript', (e) => events.push(`final ${e.text}`));
  l.ingest(frame(0, tone(400)));
  await settle();
  l.ingest(frame(0, quiet(900)));
  await settle();
  assert.deepStrictEqual(events, ['Yeah.', '']);
});
