// High-precision sample-rate conversion, on the audio thread (audio.js, the decks' 'hq' mode).
//
// The output device runs at one rate (48 kHz on most PCs), and a song made at another (44.1 kHz: most CDs and
// most downloads) has to be converted to it. Chromium's own converter, the one an <audio> element feeds Web
// Audio through, is built for speed: it interpolates between 32 precomputed filter positions, which leaves
// noise and distortion at about -68 dB on a 15 kHz tone (measured): far worse than the 16- or 24-bit file.
// Here the song arrives already decoded, sample for sample as it was mastered (audio.js decodes it at its own
// rate, which is exact), and each output sample is computed from the input with a long windowed-sinc filter:
//   * Kaiser window, 140 dB stopband: past the 24-bit floor (-144 dB), so nothing of the filter is audible
//   * flat to 20 kHz (or 45% of the lower rate, for rates under 44.1 kHz), cut off by the lower rate's Nyquist: no images, no aliasing
//   * the exact phase for every output sample when the two rates are in a simple ratio (44.1 -> 48 kHz is
//     147:160, so 160 phases), else a fine table (1024 phases) interpolated, still below -130 dB
// It costs a few percent of one core while playing.
const STOP_DB = 140;
const FINE = 1024;

const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };
function bessel0(x) {
  let s = 1, t = 1;
  for (let k = 1; k < 200; k++) { t *= (x / (2 * k)) ** 2; s += t; if (t < s * 1e-17) break; }
  return s;
}

// the filter for one pair of rates: taps[p * W + j] weighs input sample n0 - H + 1 + j for an output sample
// that falls at n0 + p / P (in input samples)
const designs = new Map();
function design(inRate, outRate) {
  const key = inRate + '>' + outRate;
  if (designs.has(key)) return designs.get(key);
  const g = gcd(inRate, outRate), L = outRate / g, M = inRate / g;
  const exact = L <= 4096;
  const P = exact ? L : FINE;
  const lo = Math.min(inRate, outRate);
  const fpass = Math.min(20000, 0.4535 * lo), fstop = 0.5 * lo;
  const fc = (fpass + fstop) / 2 / inRate; // cutoff, cycles per input sample
  const N = Math.ceil((STOP_DB - 7.95) / (14.36 * ((fstop - fpass) / inRate)));
  const H = Math.ceil(N / 2), W = 2 * H;
  const beta = 0.1102 * (STOP_DB - 8.7), ib = bessel0(beta);
  const rows = exact ? P : P + 1; // the fine table has one more row, to interpolate into
  const taps = new Float64Array(rows * W);
  for (let p = 0; p < rows; p++) {
    const frac = p / P;
    let sum = 0;
    for (let j = 0; j < W; j++) {
      const tau = frac + H - 1 - j; // the output sample's distance from this input sample
      const r = tau / H;
      const win = Math.abs(r) >= 1 ? 0 : bessel0(beta * Math.sqrt(1 - r * r)) / ib;
      const x = 2 * fc * tau;
      const v = (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)) * win;
      taps[p * W + j] = v;
      sum += v;
    }
    for (let j = 0; j < W; j++) taps[p * W + j] /= sum; // unity gain at every phase
  }
  const d = { exact, P, L, M, H, W, taps, step: inRate / outRate };
  designs.set(key, d);
  return d;
}

class HqResampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ch = null;
    this.port.onmessage = (e) => this._msg(e.data);
    this.q = 0;
  }

  _msg(d) {
    if (d.type === 'clear') { this.ch = null; this.playing = false; this.gen = d.gen; return; }
    if (d.type === 'load' || d.type === 'more') {
      // 'more': the whole song, replacing the first part it started from (the same samples, so it carries on)
      if (d.type === 'more' && d.gen !== this.gen) return;
      this.gen = d.gen;
      this.ch = d.ch;
      this.len = d.ch[0].length;
      this.complete = d.complete;
      this.avail = d.complete ? this.len : Math.max(0, this.len - d.guard);
      this.rate = d.rate;
      this.f = design(d.rate, sampleRate);
      if (d.type === 'load') { this._seek(d.pos || 0); this.playing = !!d.playing; this.ended = false; }
      this._report();
      return;
    }
    if (d.gen !== this.gen) return;
    if (d.type === 'seek') { this._seek(d.t); this.ended = false; }
    else if (d.type === 'play') { this.playing = true; this.ended = false; }
    else if (d.type === 'pause') this.playing = false;
    this._report();
  }

  // position: input sample n0, plus p / P of a sample (exact) or frac (fine)
  _seek(t) {
    const x = Math.max(0, t * this.rate);
    this.n0 = Math.floor(x);
    const f = this.f;
    if (f.exact) {
      this.p = Math.round((x - this.n0) * f.L);
      if (this.p >= f.L) { this.p -= f.L; this.n0++; }
    } else this.frac = x - this.n0;
  }

  _pos() { return (this.n0 + (this.f.exact ? this.p / this.f.L : this.frac)) / this.rate; }

  _report() {
    if (!this.ch) return;
    this.port.postMessage({ type: 'pos', gen: this.gen, t: this._pos(), playing: !!this.playing, waiting: !!this.waiting });
  }

  process(_, outputs) {
    if (!this.playing || !this.ch) return true;
    const out = outputs[0], oL = out[0], oR = out[1] || out[0], n = oL.length;
    const f = this.f, W = f.W, H = f.H, taps = f.taps, len = this.len;
    const xL = this.ch[0], xR = this.ch[1] || this.ch[0];
    let n0 = this.n0, p = this.p, frac = this.frac;
    this.waiting = false;
    for (let k = 0; k < n; k++) {
      const base = n0 - H + 1;
      if (base >= len) { // past the end (and the filter's ring-out after it)
        if (this.complete) { this.playing = false; this.ended = true; this.port.postMessage({ type: 'ended', gen: this.gen }); }
        break;
      }
      if (!this.complete && n0 + H >= this.avail) { this.waiting = true; break; } // the rest isn't decoded yet
      let a = 0, b = 0;
      if (f.exact) {
        const o = p * W;
        if (base >= 0 && base + W <= len) {
          for (let j = 0; j < W; j++) { const c = taps[o + j]; a += c * xL[base + j]; b += c * xR[base + j]; }
        } else {
          for (let j = 0; j < W; j++) { const i = base + j; if (i < 0 || i >= len) continue; const c = taps[o + j]; a += c * xL[i]; b += c * xR[i]; }
        }
        p += f.M;
        if (p >= f.L) { n0 += Math.floor(p / f.L); p %= f.L; }
      } else {
        const ph = frac * f.P, r = Math.floor(ph), w = ph - r, o0 = r * W, o1 = o0 + W;
        for (let j = 0; j < W; j++) {
          const i = base + j; if (i < 0 || i >= len) continue;
          const c = taps[o0 + j] + w * (taps[o1 + j] - taps[o0 + j]);
          a += c * xL[i]; b += c * xR[i];
        }
        frac += f.step;
        const s = Math.floor(frac); n0 += s; frac -= s;
      }
      oL[k] = a;
      if (oR !== oL) oR[k] = b;
    }
    this.n0 = n0; this.p = p; this.frac = frac;
    if (++this.q % 16 === 0 || !this.playing) this._report();
    return true;
  }
}

registerProcessor('hq-resampler', HqResampler);
