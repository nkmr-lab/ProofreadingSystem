// audioWorklet.js — pr の録音キャプチャ（AudioWorklet）。
//   マイク音を 24kHz・16bit・モノラルに直し、100ms ごとに { pcm, db } をメインスレッドへ渡す。
//   AudioContext は 44.1k/48k で動くので、間引く前に低域通過(≈10.8kHz)でアンチエイリアスする。
//   LabRec(rec.nkmr.io worklet.js, 16kHz) を基に、pr 用に OUT_RATE=24000 へ調整したもの。
//   渡すもの: { pcm: ArrayBuffer(FRAME サンプルの Int16), db: その100msの大きさ(dBFS) }

const OUT_RATE = 24000;
const FRAME = 2400;            // 100ms @ 24kHz

class PrCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / OUT_RATE;   // 入力→出力の間引き比（例: 48000/24000 = 2）
    this.t = 0;
    this.prev = 0;
    this.buf = new Int16Array(FRAME);
    this.n = 0;
    this.sum = 0;
    this.alive = true;
    // 2次バターワース低域通過。24kHz に間引くので Nyquist(12k) 手前 ≈10.8kHz より上を落とす。
    const fc = Math.min(10800, sampleRate * 0.45);
    const w = 2 * Math.PI * fc / sampleRate, cs = Math.cos(w), al = Math.sin(w) / (2 * Math.SQRT1_2);
    const a0 = 1 + al;
    this.b0 = (1 - cs) / 2 / a0; this.b1 = (1 - cs) / a0; this.b2 = this.b0;
    this.a1 = -2 * cs / a0; this.a2 = (1 - al) / a0;
    this.x1 = 0; this.x2 = 0; this.y1 = 0; this.y2 = 0;
    this.port.onmessage = (e) => { if (e.data === 'stop') this.alive = false; };
  }

  out(v) {
    const s = Math.max(-1, Math.min(1, v));
    this.sum += s * s;
    this.buf[this.n++] = s < 0 ? s * 32768 : s * 32767;
    if (this.n === FRAME) {
      const rms = Math.sqrt(this.sum / FRAME);
      const db = rms > 0 ? Math.max(-99, 20 * Math.log10(rms)) : -99;
      const pcm = this.buf.buffer;
      this.port.postMessage({ pcm, db }, [pcm]);
      this.buf = new Int16Array(FRAME);
      this.n = 0;
      this.sum = 0;
    }
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        const x = ch[i];
        const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
        this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
        while (this.t <= 1) {
          this.out(this.prev + (y - this.prev) * this.t);
          this.t += this.ratio;
        }
        this.t -= 1;
        this.prev = y;
      }
    }
    return this.alive;
  }
}

registerProcessor('pr-capture', PrCapture);
