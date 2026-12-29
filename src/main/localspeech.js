'use strict';

/**
 * Speech to text on this Mac, through bin/transcriber (see
 * src/native/transcriber): FluidAudio running Parakeet, which is what
 * FluidVoice dictates with.
 *
 * Sending each clip to a model over the network was most of the wait between
 * someone speaking and their words appearing. Here a clip takes well under a
 * tenth of a second, costs nothing and never leaves the machine -- cheap enough
 * to run again and again while they are still talking.
 *
 * It needs Apple silicon and macOS 14, understands English only, and wants a
 * 450 MB model. Without any of those the call is heard online, as before.
 */

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLIP_TIMEOUT = 20000;   // a clip takes ~50ms; this only catches a hang

function helperPath() {
  const candidates = [
    path.join(__dirname, '..', '..', 'bin', 'transcriber'),
    path.join(process.resourcesPath || '', 'bin', 'transcriber'),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || candidates[0];
}

function canRunHere(bin) {
  return process.platform === 'darwin' && process.arch === 'arm64'
    && Number(os.release().split('.')[0]) >= 23      // Darwin 23 is macOS 14
    && fs.existsSync(bin);
}

/** Call `fn` with each JSON line of a stream. */
function eachLine(stream, fn) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (d) => {
    const lines = (buf + d).split('\n');
    buf = lines.pop();
    for (const line of lines) {
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      fn(msg);
    }
  });
}

/**
 * state: unsupported | missing (no model) | downloading | loading | ready | off
 * Emits 'state' with { state, progress, error } whenever that changes.
 */
class LocalSpeech extends EventEmitter {
  constructor({ bin = helperPath(), supported = canRunHere(bin) } = {}) {
    super();
    this.bin = bin;
    this.state = supported ? 'off' : 'unsupported';
    this.progress = 0;
    this.error = '';
    this.proc = null;
    this.starting = null;
    this.waiting = new Map();   // clip id -> { resolve, reject, timer }
    this.nextId = 1;
  }

  status() {
    return { state: this.state, progress: this.progress, error: this.error };
  }

  set(state, { progress = 0, error = '' } = {}) {
    Object.assign(this, { state, progress, error });
    this.emit('state', this.status());
  }

  /** Load the model. Resolves true once clips can be sent, false if they cannot. */
  start() {
    if (this.state === 'unsupported' || this.state === 'downloading') return Promise.resolve(false);
    if (!this.starting) this.starting = this.launch();
    return this.starting;
  }

  launch() {
    return new Promise((resolve) => {
      this.set('loading');
      const proc = spawn(this.bin, [], { stdio: ['pipe', 'pipe', 'ignore'] });
      this.proc = proc;
      let refused = '';

      eachLine(proc.stdout, (msg) => {
        if (msg.ready) { this.set('ready'); resolve(true); return; }
        if (!msg.id) { refused = msg.error || refused; return; }
        const clip = this.waiting.get(msg.id);
        if (!clip) return;
        this.settle(msg.id);
        if (msg.error) clip.reject(new Error(msg.error));
        else clip.resolve(msg.text || '');
      });

      // Writing to a helper that just died is reported by its exit, below.
      proc.stdin.on('error', () => {});

      const ended = (why) => {
        if (this.proc !== proc) { resolve(false); return; }   // stopped on purpose
        this.proc = null;
        this.starting = null;
        for (const [id, clip] of [...this.waiting]) {
          this.settle(id);
          clip.reject(new Error('The speech engine stopped.'));
        }
        this.set(/not on this Mac/.test(why) ? 'missing' : 'off', { error: why });
        resolve(false);
      };
      proc.on('error', (err) => ended(err.message));
      proc.on('close', () => ended(refused));
    });
  }

  settle(id) {
    clearTimeout(this.waiting.get(id)?.timer);
    this.waiting.delete(id);
  }

  /** s16le mono 16 kHz in, text out. */
  async transcribe(pcm) {
    if (!(await this.start())) throw new Error('The speech engine is not available.');
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.settle(id);
        reject(new Error('The speech engine took too long.'));
      }, CLIP_TIMEOUT);
      this.waiting.set(id, { resolve, reject, timer });

      const head = Buffer.alloc(8);
      head.writeUInt32LE(id, 0);
      head.writeUInt32LE(pcm.length, 4);
      this.proc.stdin.write(head);
      this.proc.stdin.write(pcm);
    });
  }

  /** Fetch the model, then load it. */
  async download() {
    if (this.state === 'unsupported') return { ok: false, error: 'This computer cannot run it.' };
    if (this.state === 'downloading') return { ok: true, already: true };
    this.stop();
    this.set('downloading');

    const error = await new Promise((resolve) => {
      const proc = spawn(this.bin, ['--download'], { stdio: ['ignore', 'pipe', 'ignore'] });
      this.downloader = proc;
      let done = false;
      let why = '';
      eachLine(proc.stdout, (msg) => {
        if (msg.done) done = true;
        else if (msg.error) why = msg.error;
        // Reported thousands of times, and again from halfway for each small part
        // after the big one. Only a new whole percent is worth passing on.
        else if (msg.progress >= this.progress + 0.01) this.set('downloading', { progress: msg.progress });
      });
      proc.on('error', (err) => resolve(err.message));
      proc.on('close', () => resolve(done ? '' : why || 'The download stopped before it finished.'));
    });
    this.downloader = null;

    this.set(error ? 'missing' : 'off', { error });
    if (error) return { ok: false, error };
    return (await this.start()) ? { ok: true } : { ok: false, error: this.error };
  }

  stop() {
    const { proc } = this;
    this.proc = null;
    this.starting = null;
    this.downloader?.kill('SIGTERM');
    for (const [id, clip] of [...this.waiting]) {
      this.settle(id);
      clip.reject(new Error('The speech engine stopped.'));
    }
    if (!proc) return;
    proc.kill('SIGTERM');
    this.set('off');
  }
}

module.exports = { LocalSpeech };
