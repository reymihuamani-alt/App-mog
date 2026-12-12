/* Mog — exportación cuadro por cuadro (WebCodecs), como los editores profesionales.
 *
 * En vez de grabar la pantalla en tiempo real (que pierde cuadros si el teléfono va lento o se sale de la app),
 * se dibuja cada cuadro del video final a 30 cuadros/s, se codifica en H.264 y se arma un MP4 con el audio completo.
 *
 * - FrameReader: lee el cuadro EXACTO de un video en cualquier instante. mp4box.js solo lee la estructura del
 *   archivo (no los datos); cada cuadro se lee del archivo cuando hace falta y lo decodifica VideoDecoder.
 * - stretch: cambia la velocidad del audio sin cambiar el tono (como hace el reproductor al ver la vista previa).
 * - encodeAudio / videoConfig / audioConfig: codificadores que el teléfono soporte.
 *
 * Usa las globales MP4Box y DataStream (vendor/mp4box.all.min.js) y Mp4Muxer (vendor/mp4-muxer.js).
 */
"use strict";

const MogExport = (() => {
  const supported = () =>
    typeof VideoEncoder === "function" && typeof VideoDecoder === "function" && typeof VideoFrame === "function" &&
    typeof EncodedVideoChunk === "function" && typeof OfflineAudioContext === "function";

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ---------------- Lector de cuadros ---------------- */

  // Lee solo la estructura del MP4/MOV (moov y fragmentos); el contenido (mdat) se salta.
  async function parse(blob) {
    const f = MP4Box.createFile(false);
    let info = null, err = null;
    f.onReady = (i) => { info = i; };
    f.onError = (e) => { err = e; };
    const CH = 1 << 21;
    let pos = 0, guard = 0;
    while (pos < blob.size && !err && guard++ < 100000) {
      const ab = await blob.slice(pos, pos + CH).arrayBuffer();
      ab.fileStart = pos;
      const next = f.appendBuffer(ab);
      pos = next > pos ? next : pos + ab.byteLength;
    }
    f.flush();
    if (err) throw new Error("mp4box: " + err);
    if (!info) throw new Error("formato de video no compatible");
    return { f, info };
  }

  class FrameReader {
    static async open(blob) {
      const { f, info } = await parse(blob);
      const tr = info.videoTracks?.[0];
      if (!tr) throw new Error("el archivo no tiene video");
      const trak = f.getTrackById(tr.id);
      const samples = trak.samples || [];
      if (!samples.length) throw new Error("video sin cuadros");
      const entry = trak.mdia.minf.stbl.stsd.entries[0];
      const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
      let description;
      if (box) {
        const ds = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
        box.write(ds);
        description = new Uint8Array(ds.buffer, 8); // sin la cabecera de la caja
      }
      const config = { codec: tr.codec.startsWith("vp08") ? "vp8" : tr.codec, codedWidth: tr.video.width, codedHeight: tr.video.height, description };
      const ok = await VideoDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
      if (!ok.supported) throw new Error("el teléfono no decodifica " + tr.codec);
      // giro del video (los celulares graban acostado y marcan el giro en la matriz)
      const m = tr.matrix || [65536, 0, 0, 0, 65536, 0];
      const rotation = ((Math.round((Math.atan2(m[1], m[0]) * 180) / Math.PI / 90) * 90) % 360 + 360) % 360;
      // lista de edición: el instante 0 del video corresponde a este tiempo del medio
      const ts = trak.mdia.mdhd.timescale;
      let shift = 0;
      const el = trak.edts?.elst?.entries;
      if (el?.length) {
        const mts = f.moov?.mvhd?.timescale || ts;
        let empty = 0;
        for (const x of el) {
          if (x.media_time === -1) empty += x.segment_duration / mts;
          else { shift = x.media_time / ts - empty; break; }
        }
      }
      return new FrameReader(blob, samples, ts, config, rotation, shift);
    }

    constructor(blob, samples, ts, config, rotation, shift) {
      Object.assign(this, { blob, samples, ts, config, rotation, shift });
      this.n = samples.length;
      this.us = (s) => Math.round((s.cts * 1e6) / ts);
      // orden de presentación (con cuadros B el orden de decodificación es distinto)
      this.byPts = samples.map((s, i) => ({ t: s.cts / ts, us: this.us(s), di: i })).sort((a, b) => a.t - b.t);
      this.held = null;
      this.q = [];
      this.err = null;
      this.win = null;
      this.winStart = 0;
      this.dec = null; // se abre al pedir el primer cuadro (los teléfonos tienen pocos decodificadores)
      this.next = 0;
    }

    makeDecoder() {
      this.dec = new VideoDecoder({
        output: (fr) => { this.q.push(fr); this.wake?.(); },
        error: (e) => { this.err = e; this.wake?.(); },
      });
      this.dec.ondequeue = () => this.wake?.();
      this.dec.configure(this.config);
      this.next = 0;
      this.flushed = false;
    }

    wait(ms = 60) {
      return new Promise((r) => {
        const tm = setTimeout(() => { this.wake = null; r(); }, ms);
        this.wake = () => { clearTimeout(tm); this.wake = null; r(); };
      });
    }

    dropQueue() { for (const fr of this.q) fr.close(); this.q = []; }

    // posiciona el decodificador en el cuadro clave `ki` (orden de decodificación)
    seekTo(ki) {
      try { this.dec.reset(); } catch { this.dec = null; }
      this.dropQueue();
      this.held?.close();
      this.held = null;
      if (!this.dec || this.dec.state === "closed") this.makeDecoder();
      else { this.dec.configure(this.config); this.flushed = false; }
      this.next = ki;
    }

    async read(s) {
      if (!this.win || s.offset < this.winStart || s.offset + s.size > this.winStart + this.win.byteLength) {
        this.winStart = s.offset;
        this.win = await this.blob.slice(s.offset, s.offset + Math.max(s.size, 4 << 20)).arrayBuffer();
      }
      return new Uint8Array(this.win, s.offset - this.winStart, s.size);
    }

    // Cuadro que se ve en el instante t (segundos del video). El VideoFrame es del lector: no cerrarlo.
    async frameAt(t) {
      if (!this.dec) this.makeDecoder();
      const m = t + this.shift + 0.002;
      let lo = 0, hi = this.byPts.length - 1, k = 0;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (this.byPts[mid].t <= m) { k = mid; lo = mid + 1; } else hi = mid - 1; }
      const want = this.byPts[k];
      if (this.held && this.held.timestamp === want.us) return this.held;
      let ki = want.di;
      while (ki > 0 && !this.samples[ki].is_sync) ki--;
      const heldUs = this.held ? this.held.timestamp : -Infinity;
      // volver atrás, saltar lejos o seguir después de vaciar el decodificador: empezar desde el cuadro clave
      if (want.us < heldUs || ki > this.next + 15 || (this.flushed && this.next < this.n) || (this.next === 0 && ki > 0)) this.seekTo(ki);
      let idle = 0;
      for (;;) {
        if (this.err) throw this.err;
        while (this.q.length && this.q[0].timestamp <= want.us) { this.held?.close(); this.held = this.q.shift(); }
        if (this.held && this.held.timestamp === want.us) return this.held;
        if (this.q.length) return this.held || this.q[0]; // ya pasó: el más cercano
        if (this.next < this.n && this.next <= want.di + 24) {
          if (this.dec.decodeQueueSize > 6) { await this.wait(); continue; }
          const s = this.samples[this.next++];
          const data = await this.read(s);
          this.dec.decode(new EncodedVideoChunk({ type: s.is_sync ? "key" : "delta", timestamp: this.us(s), duration: Math.round((s.duration * 1e6) / this.ts), data }));
          if (this.dec.decodeQueueSize > 2) await this.wait(20);
          continue;
        }
        if (!this.flushed && (this.next >= this.n || idle > 8)) {
          // fin del video (o el decodificador retiene cuadros): vaciarlo
          await this.dec.flush().catch((e) => { this.err ||= e; });
          this.flushed = true;
          continue;
        }
        if (this.flushed) return this.held || null;
        idle++;
        await this.wait(60);
      }
    }

    // libera el decodificador cuando el video ya no se ve (se vuelve a abrir si hace falta)
    release() {
      if (!this.dec) return;
      this.dropQueue();
      this.held?.close();
      this.held = null;
      try { this.dec.close(); } catch {}
      this.dec = null;
      this.next = 0;
      this.flushed = false;
    }

    close() {
      this.dropQueue();
      this.held?.close();
      this.held = null;
      try { this.dec?.close(); } catch {}
      this.win = null;
    }
  }

  /* ---------------- Audio: velocidad sin cambiar el tono (WSOLA) ---------------- */

  function stretch(buf, t0, t1, rate, ctx) {
    const sr = buf.sampleRate, C = buf.numberOfChannels;
    const a = Math.max(0, Math.floor(t0 * sr)), b = Math.min(buf.length, Math.ceil(t1 * sr));
    const inLen = b - a;
    const outLen = Math.max(1, Math.round(inLen / rate));
    const out = ctx.createBuffer(C, outLen, sr);
    const N = Math.round(sr * 0.04) & ~1, H = N / 2, tol = Math.round(sr * 0.012);
    const win = new Float32Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
    const ins = [...Array(C)].map((_, c) => buf.getChannelData(c).subarray(a, b));
    const outs = [...Array(C)].map((_, c) => out.getChannelData(c));
    const mono = ins[0];
    let prev = 0; // posición de entrada del cuadro anterior
    for (let o = 0, k = 0; o < outLen; o += H, k++) {
      const nominal = Math.round(k * H * rate);
      let best = nominal;
      if (k > 0) {
        // buscar el desplazamiento que mejor continúa la forma de onda (correlación sobre muestras salteadas)
        const nat = prev + H;
        let bestC = -Infinity;
        for (let d = -tol; d <= tol; d += 4) {
          const p = nominal + d;
          if (p < 0 || p + N > inLen) continue;
          let s = 0;
          for (let i = 0; i < H; i += 4) s += mono[p + i] * (nat + i < inLen ? mono[nat + i] : 0);
          if (s > bestC) { bestC = s; best = p; }
        }
      }
      best = Math.max(0, Math.min(inLen - 1, best));
      for (let c = 0; c < C; c++) {
        const x = ins[c], y = outs[c];
        for (let i = 0; i < N && o + i < outLen; i++) if (best + i < inLen) y[o + i] += x[best + i] * win[i];
      }
      prev = best;
    }
    return out;
  }

  /* ---------------- Codificadores ---------------- */

  async function videoConfig(width, height, bitrate, framerate) {
    const base = { width, height, bitrate, framerate, latencyMode: "quality", avc: { format: "avc" } };
    // High 4.0 → Main → Baseline (los primeros dan mejor calidad con el mismo peso)
    for (const codec of ["avc1.640028", "avc1.4d0028", "avc1.42e028", "avc1.42001f"]) {
      for (const hw of ["prefer-hardware", "no-preference"]) {
        const cfg = { ...base, codec, hardwareAcceleration: hw };
        try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) return cfg; } catch {}
      }
    }
    return null;
  }

  async function audioConfig() {
    if (typeof AudioEncoder !== "function") return null;
    for (const [codec, mux] of [["mp4a.40.2", "aac"], ["opus", "opus"]]) {
      const cfg = { codec, sampleRate: 48000, numberOfChannels: 2, bitrate: 192000 };
      try { if ((await AudioEncoder.isConfigSupported(cfg)).supported) return { cfg, mux }; } catch {}
    }
    return null;
  }

  async function encodeAudio(buf, cfg, onProgress) {
    const chunks = [];
    let err = null;
    const enc = new AudioEncoder({ output: (c, m) => chunks.push([c, m]), error: (e) => { err = e; } });
    enc.configure(cfg);
    const C = buf.numberOfChannels, sr = buf.sampleRate, n = buf.length, step = 4800;
    for (let i = 0; i < n; i += step) {
      if (err) throw err;
      const len = Math.min(step, n - i);
      const data = new Float32Array(len * C);
      for (let c = 0; c < C; c++) data.set(buf.getChannelData(c).subarray(i, i + len), c * len);
      const ad = new AudioData({ format: "f32-planar", sampleRate: sr, numberOfFrames: len, numberOfChannels: C, timestamp: Math.round((i * 1e6) / sr), data });
      enc.encode(ad);
      ad.close();
      if (enc.encodeQueueSize > 16) { await sleep(0); onProgress?.(i / n); }
    }
    await enc.flush();
    enc.close();
    if (err) throw err;
    return chunks;
  }

  return { supported, FrameReader, stretch, videoConfig, audioConfig, encodeAudio, sleep };
})();
