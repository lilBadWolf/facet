// Browser audio: push-to-talk mic capture -> 16 kHz WAV, and gapless speech playback
// with a live envelope for lip-sync. listen() records hands-free until you stop talking (vad.js).

import { Vad, FRAME_MS, frameDb } from "./vad.js";

const CAPTURE_WORKLET = `
class Capture extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0][0];
    if (ch) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor("capture", Capture);
`;

export class AudioIO {
  constructor() {
    this.ctx = null;
    this.mic = null;
    this.recording = false;
    this.chunks = [];
    this.micLevel = 0;
    this.playhead = 0;
    this.sources = new Set();
    this.level = 0;
    this.bright = 0.5;
    // 0..1 slider position, shared by every page (face, Studio, gallery) via localStorage.
    this.volume = Number(localStorage.getItem("facet.volume") ?? 1);
    this.lineShare = 1;           // the share of the volume the line playing now gets (idle lines: less)
  }

  setVolume(v) {
    this.volume = Math.min(1, Math.max(0, v));
    localStorage.setItem("facet.volume", String(this.volume));
    if (this.vol) { this.vol.gain.cancelScheduledValues(0); this.vol.gain.value = (this.volume * this.lineShare) ** 2; }
  }

  // Must be called from a user gesture (browser autoplay rules).
  async start() {
    // Without a tap or key press yet, a browser holds resume() until there is one: don't wait on
    // it (the first tap anywhere resumes it, see app.js); the desktop app needs no tap.
    if (this.ctx) { await Promise.race([this.ctx.resume(), new Promise((r) => setTimeout(r, 1000))]); return; }
    this.ctx = new AudioContext();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.5;
    this.out = this.ctx.createGain();
    // Volume comes after the analyser so lip-sync sees the full signal at any volume.
    // Squared: a slider feels even to the ear that way.
    this.vol = this.ctx.createGain();
    this.vol.gain.value = this.volume ** 2;
    // Loudness: Qwen3-TTS arrives around -30 LUFS, while other apps
    // play near -14. Boost ~13 dB, then limit so loud syllables don't clip. Both sit after
    // the analyser, so lip-sync levels are unchanged.
    const boost = this.ctx.createGain();
    boost.gain.value = 4.5;
    const limit = this.ctx.createDynamicsCompressor();
    limit.threshold.value = -12;
    limit.knee.value = 6;
    limit.ratio.value = 20;
    limit.attack.value = 0.002;
    limit.release.value = 0.12;
    this.out.connect(this.analyser);
    this.analyser.connect(boost).connect(limit).connect(this.vol).connect(this.ctx.destination);
    this.timeBuf = new Float32Array(this.analyser.fftSize);
    this.freqBuf = new Uint8Array(this.analyser.frequencyBinCount);
  }

  async enableMic() {
    await this.start();
    if (this.mic) return;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    const url = URL.createObjectURL(new Blob([CAPTURE_WORKLET], { type: "text/javascript" }));
    await this.ctx.audioWorklet.addModule(url);
    const src = this.ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(this.ctx, "capture");
    node.port.onmessage = (e) => {
      const buf = e.data;
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const db = 10 * Math.log10(sum / buf.length + 1e-10);
      this.micLevel = Math.max(0, Math.min(1, (db + 55) / 40));
      if (this.recording) this.chunks.push(buf);
      if (this.vad) this.feedVad(buf);
    };
    src.connect(node);
    // Keep the worklet pulled without routing the mic to the speakers.
    const mute = this.ctx.createGain(); mute.gain.value = 0;
    node.connect(mute).connect(this.ctx.destination);
    this.mic = { stream, node };
    // Unplugged (a USB microphone): let it go, so the next press opens whichever is there now.
    stream.getAudioTracks()[0]?.addEventListener("ended", () => this.disableMic());
  }

  // Asleep: hand the microphone back (the browser's mic indicator goes off).
  disableMic() {
    if (!this.mic) return;
    this.cancelListen();
    this.recording = false; this.chunks = [];
    this.mic.node.port.onmessage = null;
    this.mic.node.disconnect();
    for (const t of this.mic.stream.getTracks()) t.stop();
    this.mic = null;
    this.micLevel = 0;
  }

  startRecording() { this.cancelListen(); this.chunks = []; this.recording = true; }

  // Hands-free: record until you've spoken and gone quiet. Resolves "end" (stopRecording()
  // then has your words), "timeout" (nobody spoke) or "cancel". onStart: you began talking.
  listen({ waitMs, silenceMs, onStart } = {}) {
    this.cancelListen();
    this.chunks = []; this.recording = true;
    this.vad = new Vad({ waitMs, silenceMs });
    this.vadBuf = []; this.vadLen = 0;
    this.vadFrame = Math.round(this.ctx.sampleRate * FRAME_MS / 1000);
    return new Promise((resolve) => { this.vadDone = resolve; this.vadStart = onStart; });
  }

  cancelListen() { if (this.vad) this.endListen("cancel"); }

  endListen(result) {
    const done = this.vadDone;
    this.vad = this.vadDone = this.vadStart = null;
    if (result !== "end") { this.recording = false; this.chunks = []; }
    else this.recording = false;
    done?.(result);
  }

  // Mic blocks (128 samples) -> 20 ms frames -> the detector.
  feedVad(buf) {
    this.vadBuf.push(buf); this.vadLen += buf.length;
    while (this.vad && this.vadLen >= this.vadFrame) {
      const all = new Float32Array(this.vadLen);
      let o = 0;
      for (const b of this.vadBuf) { all.set(b, o); o += b.length; }
      const frame = all.subarray(0, this.vadFrame);
      this.vadBuf = [all.slice(this.vadFrame)]; this.vadLen -= this.vadFrame;
      const e = this.vad.feed(frameDb(frame));
      if (e === "start") {
        // Keep half a second before the speech (the first syllable), drop the wait before it.
        let keep = Math.round(this.ctx.sampleRate * 0.5), kept = [];
        for (let i = this.chunks.length - 1; i >= 0 && keep > 0; i--) { kept.unshift(this.chunks[i]); keep -= this.chunks[i].length; }
        this.chunks = kept;
        this.vadStart?.();
      } else if (e) this.endListen(e);
    }
  }

  stopRecording() {
    this.recording = false;
    const pcm = downsample(this.chunks, this.ctx.sampleRate, 16000);
    this.chunks = [];
    return { wav: encodeWav(pcm, 16000), seconds: pcm.length / 16000 };
  }

  // Queue Int16 PCM for gapless playback. share: this chunk's share of the volume (0..1), set on
  // the volume gain for when it starts, so lip-sync (before the volume) still sees the full signal.
  play(int16, rate, share = 1) {
    const f = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) f[i] = int16[i] / 32768;
    const buf = this.ctx.createBuffer(1, f.length, rate);
    buf.copyToChannel(f, 0);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.out);
    const t = Math.max(this.ctx.currentTime + 0.03, this.playhead);
    if (share !== this.lineShare) { this.lineShare = share; this.vol.gain.setValueAtTime((this.volume * share) ** 2, t); }
    src.start(t);
    this.playhead = t + buf.duration;
    this.sources.add(src);
    src.onended = () => this.sources.delete(src);
  }

  stopPlayback() {
    for (const s of this.sources) { try { s.stop(); } catch { /* already stopped */ } }
    this.sources.clear();
    this.playhead = 0;
  }

  get playing() { return this.ctx && this.playhead > this.ctx.currentTime; }

  // Speech envelope (0..1) and spectral brightness (0..1) for lip-sync. Call per frame.
  sample() {
    if (!this.ctx) return;
    this.analyser.getFloatTimeDomainData(this.timeBuf);
    let sum = 0;
    for (const v of this.timeBuf) sum += v * v;
    const db = 10 * Math.log10(sum / this.timeBuf.length + 1e-10);
    const target = Math.max(0, Math.min(1, (db + 48) / 34));
    // fast attack, slower release reads as natural jaw motion
    this.level += (target - this.level) * (target > this.level ? 0.6 : 0.25);
    this.analyser.getByteFrequencyData(this.freqBuf);
    let lo = 0, hi = 0;
    const split = Math.floor(this.freqBuf.length * 0.08);   // ~1.9 kHz at 48 kHz
    for (let i = 2; i < this.freqBuf.length / 2; i++) (i < split ? (lo += this.freqBuf[i]) : (hi += this.freqBuf[i]));
    const b = hi / (lo + hi + 1);
    this.bright += (Math.min(1, b * 2.2) - this.bright) * 0.2;
  }
}

export function downsample(chunks, from, to) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const input = new Float32Array(total);
  let o = 0;
  for (const c of chunks) { input.set(c, o); o += c.length; }
  const ratio = from / to, n = Math.floor(total / ratio);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    // box filter over the source span: cheap anti-aliasing, fine for speech
    const s = Math.floor(i * ratio), e = Math.min(total, Math.floor((i + 1) * ratio));
    let acc = 0;
    for (let j = s; j < e; j++) acc += input[j];
    const v = acc / Math.max(1, e - s);
    out[i] = Math.max(-32768, Math.min(32767, v * 32768));
  }
  return out;
}

export function encodeWav(int16, rate) {
  const buf = new ArrayBuffer(44 + int16.length * 2);
  const v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + int16.length * 2, true); w(8, "WAVE");
  w(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, "data"); v.setUint32(40, int16.length * 2, true);
  new Int16Array(buf, 44).set(int16);
  return new Blob([buf], { type: "audio/wav" });
}
