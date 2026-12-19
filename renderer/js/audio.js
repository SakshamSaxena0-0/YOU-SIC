// Audio engine: two decks (for gapless preloading and crossfade) feeding a Web Audio DSP chain:
// preamp -> 10-band EQ -> tone (bass/treble) -> balance -> reverb -> limiter -> volume -> output
import { ANDROID } from './util.js';

export const EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const FADE = 0.14;

// Songs whose sample rate isn't the output device's go through our own converter (hqResampler.worklet.js) rather
// than Chromium's, which an <audio> element is stuck with and which measurably dulls the treble (noise and
// distortion at -68 dB on a 15 kHz tone, against -140 dB or so with ours). Songs at the device's rate keep the
// <audio> element: that path passes every bit untouched (measured). So does anything ours doesn't take on: a
// tempo other than 1 (the element keeps the pitch), more than two channels, very long files (decoded whole, a
// 30-minute song is about 600 MB), Android, or a file the browser can't decode on its own.
const HQ_MAX_SEC = 30 * 60;
const PART_BYTES = 2 * 1024 * 1024; // decoded first, so a song starts at once (about 12 s of a CD-quality FLAC)
const PART_GUARD = 0.5;             // seconds at the end of that first part not played from (a cut frame may end it)

// Moves a parameter smoothly to v (time constant tc), then sets v exactly. A setTargetAtTime on its own never
// finishes, and Chromium then treats the parameter as changing on every sample: a filter recomputes its
// coefficients per sample instead of once. On a phone (Android WebView) that made the audio thread work
// about a fifth harder, with the EQ flat.
function glide(p, v, t, tc) {
  p.cancelScheduledValues(t);
  p.setTargetAtTime(v, t, tc);
  p.setValueAtTime(v, t + tc * 6);
}

// One deck: a song playing (or waiting) through either the <audio> element ('el') or our converter ('hq'),
// with the same few controls whichever it is.
class Deck {
  constructor(engine, i) {
    this.e = engine; this.i = i; this.url = ''; this.mode = 'el';
    const ctx = engine.ctx;
    const el = (this.el = new Audio());
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    el.preservesPitch = true;
    this.gain = ctx.createGain();
    ctx.createMediaElementSource(el).connect(this.gain).connect(engine.input);
    const on = (ev, type) => el.addEventListener(ev, () => { if (this.mode === 'el') this.fire(type, ev === 'error' ? el.error : undefined); });
    on('ended', 'ended'); on('error', 'error'); on('playing', 'state'); on('pause', 'state'); on('loadedmetadata', 'meta'); on('seeked', 'seek');
    this.node = null;  // the converter, made the first time this deck needs it
    this.gen = 0;      // which song the converter's messages are about
    this.hq = {};
    this.ready = Promise.resolve();
  }

  fire(type, detail) { if (this.e.decks[this.e.cur] === this) this.e.dispatchEvent(new CustomEvent(type, { detail })); }

  // a new song on this deck (hint: the library's track, for its sample rate, channels and length)
  open(url, hint) {
    this.url = url;
    const gen = ++this.gen;
    const hq = this.e._hqFor(hint);
    if (this.node) this.node.port.postMessage({ type: 'clear', gen });
    if (!hq) { this._toEl(url); return; }
    this.mode = 'hq';
    this.el.pause();
    if (this.el.getAttribute('src')) { this.el.removeAttribute('src'); this.el.load(); }
    this.hq = { pos: 0, recv: 0, dur: hq.dur, playing: false, wantPlay: false, waiting: false, ended: false, loaded: false };
    this.ready = this._hqOpen(url, hq.rate, gen).catch((err) => {
      if (gen !== this.gen) return;
      console.warn('high-precision playback unavailable for this song; using the browser\'s', err);
      const { pos, wantPlay } = this.hq;
      this._toEl(url);
      if (pos > 0) this.el.addEventListener('loadedmetadata', () => { try { this.el.currentTime = pos; } catch {} }, { once: true });
      if (wantPlay) return this.el.play();
    });
  }

  _toEl(url) {
    this.mode = 'el';
    this.ready = Promise.resolve();
    this.el.src = url;
  }

  async _hqOpen(url, rate, gen) {
    if (!(await this.e._worklet)) throw new Error('no AudioWorklet');
    if (gen !== this.gen) return;
    if (!this.node) {
      this.node = new AudioWorkletNode(this.e.ctx, 'hq-resampler', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
      this.node.connect(this.gain);
      this.node.port.onmessage = (m) => this._hqMsg(m.data);
    }
    // decoded at the song's own rate: exactly the samples in the file, with no conversion on the way
    const oc = new OfflineAudioContext(1, 1, rate);
    const usable = (b) => b && b.sampleRate === rate && b.numberOfChannels <= 2;
    // the first couple of megabytes first, so it can start playing in a few tens of milliseconds
    let first = null;
    try {
      const r = await fetch(url, { headers: { Range: `bytes=0-${PART_BYTES - 1}` } });
      const part = await r.arrayBuffer();
      if (r.status === 206 && part.byteLength >= PART_BYTES) first = await oc.decodeAudioData(part);
    } catch {}
    if (gen !== this.gen) return;
    const whole = fetch(url).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); }).then((b) => oc.decodeAudioData(b));
    if (usable(first) && first.duration > PART_GUARD * 2) {
      this._send('load', first, false);
      // the rest, in the background: the whole song replaces the first part under the playing position
      whole.then((b) => {
        if (gen !== this.gen) return;
        if (!usable(b)) throw new Error('unusable decode');
        this._send('more', b, true);
      }).catch((err) => {
        if (gen !== this.gen) return;
        // (rare) the first part decoded but the whole didn't: carry on with the element where it had got to
        const t = this.currentTime, was = this.hq.wantPlay;
        console.warn('high-precision playback stopped for this song', err);
        this.node.port.postMessage({ type: 'clear', gen: ++this.gen });
        this._toEl(url);
        this.el.addEventListener('loadedmetadata', () => { try { this.el.currentTime = t; } catch {} if (was) this.el.play().catch(() => {}); }, { once: true });
      });
      return;
    }
    const b = await whole;
    if (gen !== this.gen) return;
    if (!usable(b)) throw new Error('unusable decode');
    this._send('load', b, true);
  }

  // hand the decoded channels to the converter (moved, not copied: no pause on this thread)
  _send(type, buf, complete) {
    const ch = [];
    for (let c = 0; c < buf.numberOfChannels; c++) ch.push(buf.getChannelData(c));
    const h = this.hq;
    if (complete) h.dur = buf.duration;
    else if (!h.dur) h.dur = buf.duration;
    this.node.port.postMessage({ type, gen: this.gen, ch, rate: buf.sampleRate, complete, guard: Math.round(PART_GUARD * buf.sampleRate),
      pos: h.pos, playing: h.wantPlay }, ch.map((a) => a.buffer));
    if (type === 'load') {
      h.loaded = true; h.recv = performance.now();
      if (h.wantPlay) { h.playing = true; h.ended = false; }
      this.fire('meta');
    }
  }

  _hqMsg(d) {
    if (d.gen !== this.gen || this.mode !== 'hq') return;
    const h = this.hq;
    if (d.type === 'pos') { h.pos = d.t; h.recv = performance.now(); h.waiting = d.waiting; }
    else if (d.type === 'ended') { h.playing = false; h.wantPlay = false; h.ended = true; h.pos = h.dur; this.fire('ended'); }
  }

  _post(type, extra) { if (this.mode === 'hq' && this.hq.loaded) this.node.port.postMessage({ type, gen: this.gen, ...extra }); }

  async play() {
    if (this.mode === 'el') return this.el.play();
    const gen = this.gen, h = this.hq;
    h.wantPlay = true;
    await this.ready;
    if (gen !== this.gen) return;
    if (this.mode === 'el') return this.el.play(); // fell back while it was getting ready
    if (!h.wantPlay) return;
    if (h.ended) { h.pos = 0; this._post('seek', { t: 0 }); }
    h.playing = true; h.ended = false; h.recv = performance.now();
    this._post('play');
    this.fire('state');
  }

  pause() {
    if (this.mode === 'el') { this.el.pause(); return; }
    const h = this.hq;
    if (!h.wantPlay && !h.playing) return;
    h.pos = this.currentTime;
    h.wantPlay = false; h.playing = false;
    this._post('pause');
    this.fire('state');
  }

  seek(t) {
    if (this.mode === 'el') { try { this.el.currentTime = t; } catch {} return; }
    const h = this.hq;
    h.pos = Math.max(0, t); h.ended = false; h.recv = performance.now();
    this._post('seek', { t: h.pos });
    queueMicrotask(() => this.fire('seek'));
  }

  // forget the song (stop)
  reset() {
    this.gen++;
    if (this.node) this.node.port.postMessage({ type: 'clear', gen: this.gen });
    this.mode = 'el';
    this.hq = {};
    this.ready = Promise.resolve();
    this.el.pause(); this.el.removeAttribute('src'); this.el.load();
    this.url = '';
  }

  get currentTime() {
    if (this.mode === 'el') return this.el.currentTime || 0;
    const h = this.hq;
    // the converter reports where it is every ~40 ms; in between, the clock runs on from the last report
    const t = h.playing && h.loaded && !h.waiting ? h.pos + (performance.now() - h.recv) / 1000 : h.pos || 0;
    return h.dur ? Math.min(t, h.dur) : t;
  }
  get duration() {
    if (this.mode === 'el') return isFinite(this.el.duration) ? this.el.duration : 0;
    return this.hq.dur || 0;
  }
  get paused() { return this.mode === 'el' ? this.el.paused : !this.hq.wantPlay; }
  get ended() { return this.mode === 'el' ? this.el.ended : !!this.hq.ended; }
}

export class AudioEngine extends EventTarget {
  constructor() {
    super();
    const ctx = (this.ctx = new AudioContext({ latencyHint: 'playback' }));
    // our converter's code, loaded once (false: not available, the <audio> element plays everything)
    this._worklet = !ANDROID && ctx.audioWorklet
      ? ctx.audioWorklet.addModule(new URL('./hqResampler.worklet.js', import.meta.url).href).then(() => true, (e) => { console.warn('AudioWorklet failed to load', e); return false; })
      : Promise.resolve(false);
    this._workletOk = null;
    this._worklet.then((ok) => (this._workletOk = ok));
    this.input = ctx.createGain();
    this.preamp = ctx.createGain();
    this.bands = EQ_FREQS.map((f, i) => {
      const b = ctx.createBiquadFilter();
      b.type = i === 0 ? 'lowshelf' : i === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
      b.frequency.value = f;
      b.Q.value = 1.3;
      b.gain.value = 0;
      return b;
    });
    this.bass = ctx.createBiquadFilter(); this.bass.type = 'lowshelf'; this.bass.frequency.value = 110;
    this.treble = ctx.createBiquadFilter(); this.treble.type = 'highshelf'; this.treble.frequency.value = 7000;
    this.panner = ctx.createStereoPanner();

    // reverb: send/return
    this.revIn = ctx.createGain();
    this.revDry = ctx.createGain();
    this.revPre = ctx.createDelay(1);
    this.revConv = ctx.createConvolver();
    this.revHP = ctx.createBiquadFilter(); this.revHP.type = 'highpass'; this.revHP.frequency.value = 80;
    this.revLP = ctx.createBiquadFilter(); this.revLP.type = 'lowpass'; this.revLP.frequency.value = 9000;
    this.revWet = ctx.createGain();
    this.revEcho = ctx.createGain();
    this.revOut = ctx.createGain();
    this.revIn.connect(this.revDry).connect(this.revOut);
    this.revIn.connect(this.revPre);
    this.revPre.connect(this.revConv).connect(this.revHP).connect(this.revLP).connect(this.revWet).connect(this.revOut);
    this.revPre.connect(this.revEcho).connect(this.revOut);

    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -1.5;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.002;
    this.limiter.release.value = 0.12;

    this.visTap = ctx.createGain();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.78;
    this.volume = ctx.createGain();
    this.master = ctx.createGain(); // used for sleep-timer fades
    this.visTap.connect(this.analyser);
    this.volume.connect(this.master).connect(ctx.destination);

    this.opts = { eq: true, tone: true, limiter: false, reverb: false };
    this.tempo = 1;
    this.decks = [new Deck(this, 0), new Deck(this, 1)];
    this.cur = 0;
    this.preloaded = null;
    this.reverbParams = { mix: 0.3, size: 0.5, damp: 0.5, filter: 0.1, fade: 0.5, predelay: 0.2, predelayMix: 0.1 };
    this._buildImpulse();
    this._route();
  }

  // whether a song goes through our converter: {rate, dur}, or null for the <audio> element
  _hqFor(hint) {
    const f = hint && hint.fmt, rate = f && f.sampleRate, dur = (hint && hint.duration) || 0;
    if (!rate || rate === this.ctx.sampleRate || this.tempo !== 1 || (f.channels || 2) > 2 || dur > HQ_MAX_SEC || this._workletOk === false) return null;
    return { rate, dur };
  }

  get deck() { return this.decks[this.cur]; }
  get el() { return this.deck.el; }
  get currentTime() { return this.deck.currentTime; }
  get duration() { return this.deck.duration; }
  get playing() { return !this.deck.paused && !this.deck.ended; }
  // how the current song reaches the output: 'hq' (our converter, from its rate to the device's) or 'el'
  get path() { return { mode: this.deck.mode, outRate: this.ctx.sampleRate }; }

  _route() {
    const nodes = [this.input, this.preamp];
    if (this.opts.eq) nodes.push(...this.bands);
    if (this.opts.tone) nodes.push(this.bass, this.treble);
    nodes.push(this.panner);
    if (this.opts.reverb) nodes.push(this.revIn, this.revOut);
    if (this.opts.limiter) nodes.push(this.limiter);
    const all = [this.input, this.preamp, ...this.bands, this.bass, this.treble, this.panner, this.revOut, this.limiter];
    for (const n of all) { try { n.disconnect(); } catch {} }
    // revIn's internal graph stays connected; only its outer edge is rewired.
    for (let i = 0; i < nodes.length - 1; i++) {
      if (nodes[i] === this.revIn) continue; // revIn -> revOut is internal
      nodes[i].connect(nodes[i + 1]);
    }
    const last = nodes[nodes.length - 1];
    last.connect(this.volume);
    last.connect(this.visTap);
  }

  setOption(name, on) { this.opts[name] = !!on; this._route(); }

  async load(url, { play = true, at = 0, hint = null } = {}) {
    this.ctx.resume();
    let deck = this.deck;
    if (this.preloaded && this.preloaded.url === url && this.preloaded.deck !== deck) {
      // Gapless path: the next track is already buffered on the other deck.
      const old = deck;
      old.pause();
      old.gain.gain.cancelScheduledValues(0);
      deck = this.preloaded.deck;
      this.cur = deck.i;
      this.preloaded = null;
    } else {
      this.decks.forEach((d) => { if (d !== deck) { d.pause(); } });
      this.preloaded = null;
      deck.open(url, hint);
    }
    deck.el.playbackRate = this.tempo;
    if (at > 0) {
      if (deck.mode === 'el') {
        await new Promise((res) => {
          if (deck.el.readyState >= 1) res();
          else deck.el.addEventListener('loadedmetadata', res, { once: true });
        });
      }
      deck.seek(at);
    }
    const g = deck.gain.gain;
    g.cancelScheduledValues(this.ctx.currentTime);
    g.setValueAtTime(play ? 0 : 1, this.ctx.currentTime);
    if (play) {
      try { await deck.play(); } catch (e) { if (e.name !== 'AbortError') throw e; }
      g.cancelScheduledValues(this.ctx.currentTime);
      g.setValueAtTime(0, this.ctx.currentTime);
      g.linearRampToValueAtTime(1, this.ctx.currentTime + 0.03);
    }
    this.dispatchEvent(new CustomEvent('state'));
  }

  preload(url, hint = null) {
    const other = this.decks[1 - this.cur];
    if (other.url === url && this.preloaded) return;
    other.pause();
    other.open(url, hint);
    if (other.mode === 'el') other.el.load();
    this.preloaded = { url, deck: other };
  }

  crossfadeTo(url, sec, hint = null) {
    this.ctx.resume();
    const from = this.deck;
    const to = this.decks[1 - this.cur];
    if (to.url !== url) to.open(url, hint);
    to.seek(0);
    to.el.playbackRate = this.tempo;
    const now = this.ctx.currentTime;
    to.gain.gain.cancelScheduledValues(now);
    to.gain.gain.setValueAtTime(0, now);
    to.gain.gain.linearRampToValueAtTime(1, now + sec);
    from.gain.gain.cancelScheduledValues(now);
    from.gain.gain.setValueAtTime(from.gain.gain.value, now);
    from.gain.gain.linearRampToValueAtTime(0, now + sec);
    this.cur = to.i;
    this.preloaded = null;
    to.play().catch(() => {});
    setTimeout(() => { if (this.deck !== from) from.pause(); }, sec * 1000 + 60);
    this.dispatchEvent(new CustomEvent('state'));
  }

  async play() {
    if (!this.deck.url) return;
    await this.ctx.resume();
    const g = this.deck.gain.gain, now = this.ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setValueAtTime(0, now);
    try { await this.deck.play(); } catch {}
    g.linearRampToValueAtTime(1, this.ctx.currentTime + FADE);
  }

  pause() {
    const deck = this.deck, g = deck.gain.gain, now = this.ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(0, now + FADE);
    clearTimeout(this._pauseT);
    this._pauseT = setTimeout(() => { if (this.deck === deck) deck.pause(); }, FADE * 1000);
    // reflect state immediately so the UI morphs without waiting for the fade
    this._pausing = true;
    setTimeout(() => (this._pausing = false), FADE * 1000 + 20);
    this.dispatchEvent(new CustomEvent('state', { detail: { pausing: true } }));
  }

  get isPlayingUi() { return this.playing && !this._pausing; }

  toggle() { this.isPlayingUi ? this.pause() : this.play(); }

  seek(t) {
    if (!this.duration) return;
    this.deck.seek(Math.max(0, Math.min(this.duration - 0.05, t)));
  }

  stop() {
    this.decks.forEach((d) => d.reset());
    this.preloaded = null;
  }

  // ---- DSP params ----
  setBand(i, db) { glide(this.bands[i].gain, db, this.ctx.currentTime, 0.015); }
  setPreamp(db) { glide(this.preamp.gain, Math.pow(10, db / 20), this.ctx.currentTime, 0.015); }
  setBass(db) { glide(this.bass.gain, db, this.ctx.currentTime, 0.015); }
  setTreble(db) { glide(this.treble.gain, db, this.ctx.currentTime, 0.015); }
  setBalance(v) { glide(this.panner.pan, v, this.ctx.currentTime, 0.015); }
  setVolume(v) { glide(this.volume.gain, v * v, this.ctx.currentTime, 0.02); }
  setTempo(r) {
    this.tempo = r;
    this.decks.forEach((d) => (d.el.playbackRate = r));
    if (r === 1) return;
    // a tempo other than 1 is the <audio> element's (it keeps the pitch): a song on our converter moves over to it
    // where it had got to, and a song waiting on the other deck is preloaded again when it's due
    if (this.preloaded && this.preloaded.deck.mode === 'hq') this.preloaded = null;
    const d = this.deck;
    if (d.mode !== 'hq') return;
    const t = d.currentTime, was = !d.paused;
    d.open(d.url, null);
    d.el.playbackRate = r;
    d.el.addEventListener('loadedmetadata', () => { d.seek(t); if (was) d.play().catch(() => {}); }, { once: true });
  }

  fadeMaster(to, sec) {
    const g = this.master.gain, now = this.ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(to, now + sec);
  }

  setReverb(params) {
    const old = this.reverbParams;
    this.reverbParams = { ...old, ...params };
    const p = this.reverbParams, t = this.ctx.currentTime;
    glide(this.revWet.gain, p.mix * 1.4, t, 0.03);
    glide(this.revDry.gain, 1 - p.mix * 0.45, t, 0.03);
    glide(this.revPre.delayTime, p.predelay * 0.25, t, 0.03);
    glide(this.revEcho.gain, p.predelayMix * 0.6, t, 0.03);
    glide(this.revLP.frequency, 20000 * Math.pow(1 - p.damp, 2) + 900, t, 0.03);
    glide(this.revHP.frequency, 20 + p.filter * p.filter * 1500, t, 0.03);
    if (old.size !== p.size || old.fade !== p.fade) {
      clearTimeout(this._irT);
      this._irT = setTimeout(() => this._buildImpulse(), 120);
    }
  }

  _buildImpulse() {
    const p = this.reverbParams;
    const rate = this.ctx.sampleRate;
    const seconds = 0.3 + p.size * 4.5;
    const decay = 1.2 + (1 - p.fade) * 6;
    const len = Math.floor(rate * seconds);
    const buf = this.ctx.createBuffer(2, len, rate);
    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const n = Math.random() * 2 - 1;
        lp += (n - lp) * (0.6 - 0.4 * (i / len)); // gets darker as the tail decays
        data[i] = lp * Math.pow(1 - i / len, decay);
      }
    }
    this.revConv.buffer = buf;
  }

  // Combined frequency response of the EQ + tone stages (for the EQ graph).
  response(freqs) {
    const f = new Float32Array(freqs);
    const mag = new Float32Array(f.length), ph = new Float32Array(f.length);
    const total = new Float32Array(f.length).fill(0);
    const stages = [...(this.opts.eq ? this.bands : []), ...(this.opts.tone ? [this.bass, this.treble] : [])];
    for (const s of stages) {
      s.getFrequencyResponse(f, mag, ph);
      for (let i = 0; i < f.length; i++) total[i] += 20 * Math.log10(mag[i] || 1e-6);
    }
    return total;
  }
}
