/* Mog — conector con Claude.
 *
 * Con el enlace privado del conector (https://…/mcp/<clave>) la app:
 *  1. recoge las órdenes que dejó Claude (poner frases, crear reels, alarmas, agregar fotos o audios) y las aplica;
 *  2. sube una copia liviana de las fotos (máx. 1280 px) y un resumen de la app (videos, audios, reels, alarmas)
 *     para que Claude pueda verlos.
 * Se sincroniza al abrir la app, al volver a ella y cada 30 s mientras está abierta.
 *
 * Usa lo que define app.js: $, DB, store, settings, uid, toast, loadImage, renderTo, canvasBlob, alarms, saveAlarms,
 * refreshAlarms, refreshGallery, refreshAudios; y window.MogStudio (studio.js).
 */
"use strict";

(() => {
  const KEY = "linkUrl";
  let url = store.get(KEY, "");
  let busy = false, lastState = "", lastOk = 0;

  const parse = (u) => {
    const m = /^(https:\/\/[^/\s]+)\/mcp\/([A-Za-z0-9_-]{16,})\/?$/.exec((u || "").trim());
    return m ? { base: m[1], token: m[2] } : null;
  };
  async function api(op, opts = {}, qs = "") {
    const c = parse(url);
    const r = await fetch(`${c.base}/app/${c.token}?op=${op}${qs}`, { cache: "no-store", ...opts });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `error ${r.status}`);
    return r;
  }
  const status = (t) => { const e = $("#linkStatus"); if (e) e.textContent = t; };

  /* ---------- aplicar órdenes de Claude ---------- */

  async function renderPhoto(rec) {
    const img = await loadImage(rec.blob);
    try {
      const c = document.createElement("canvas");
      renderTo(c, img, { text: rec.text, style: rec.style, size: rec.size, sigOn: rec.sigOn, sig: settings.sig });
      rec.rendered = await canvasBlob(c);
    } finally { URL.revokeObjectURL(img.src); }
  }

  async function fetchFile(path) {
    const r = await api("file", {}, "&path=" + encodeURIComponent(path));
    return r.blob();
  }

  const days = (d) => (Array.isArray(d) && d.length ? [...new Set(d.map(Number).filter((x) => x >= 0 && x <= 6))].sort() : null);

  async function apply(cmd) {
    const a = cmd.payload || {};
    switch (cmd.type) {
      case "photo_edit": {
        const rec = await DB.get("photos", a.photoId);
        if (!rec) throw new Error("la foto no existe");
        rec.text = String(a.text ?? "").slice(0, 300);
        if (["bar", "red", "white", "none"].includes(a.style)) rec.style = a.style;
        if (a.size) rec.size = Math.max(4, Math.min(14, +a.size));
        if (typeof a.sigOn === "boolean") rec.sigOn = a.sigOn;
        if (a.audioId) {
          if (!(await DB.get("audios", a.audioId))) throw new Error("el audio no existe");
          rec.audioId = a.audioId;
        }
        await renderPhoto(rec);
        await DB.put("photos", rec);
        return { msg: "frase puesta", gallery: true };
      }
      case "photo_add": {
        const blob = await fetchFile(a.file);
        if (!blob.type.startsWith("image/")) throw new Error("el archivo no es una imagen");
        const rec = { id: uid(), blob, rendered: null, text: String(a.text || "").slice(0, 300), style: a.style || "bar", size: 7, sigOn: true, audioId: null, created: Date.now() };
        if (rec.text) await renderPhoto(rec);
        await DB.put("photos", rec);
        api("file", { method: "DELETE" }, "&path=" + encodeURIComponent(a.file)).catch(() => {});
        return { msg: "foto agregada", id: rec.id, gallery: true };
      }
      case "audio_add": {
        const blob = await fetchFile(a.file);
        const rec = { id: uid(), name: String(a.name || "Audio").slice(0, 80), blob, created: Date.now() };
        await DB.put("audios", rec);
        api("file", { method: "DELETE" }, "&path=" + encodeURIComponent(a.file)).catch(() => {});
        return { msg: "audio agregado", id: rec.id, audios: true };
      }
      case "reel_create": {
        if (!window.MogStudio) throw new Error("el editor no está listo");
        const r = await MogStudio.importReel(a);
        return { msg: `reel «${r.name}» creado` + (r.missing.length ? ` (no existen: ${r.missing.join(", ")})` : ""), id: r.id };
      }
      case "alarm_set": {
        const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(a.hora || "") ? a.hora : null;
        if (a.photoId && !(await DB.get("photos", a.photoId))) throw new Error("la foto no existe");
        if (a.audioId && !(await DB.get("audios", a.audioId))) throw new Error("el audio no existe");
        let al;
        if (a.id) {
          al = alarms.find((x) => x.id === a.id);
          if (!al) throw new Error("la alarma no existe");
          if (time) al.time = time;
          if (days(a.dias)) al.days = days(a.dias);
          if (a.mensaje) al.text = String(a.mensaje).slice(0, 120);
          if (a.photoId !== undefined) al.photoId = a.photoId || null;
          if (a.audioId !== undefined) al.audioId = a.audioId || null;
          if (typeof a.activa === "boolean") al.on = a.activa;
          al.last = null;
        } else {
          if (!time) throw new Error("hora inválida");
          al = { id: uid(), on: a.activa ?? true, last: null, time, text: String(a.mensaje || window.ALARM_PRESETS?.[0] || "Recordatorio").slice(0, 120), days: days(a.dias) || [0, 1, 2, 3, 4, 5, 6], photoId: a.photoId || null, audioId: a.audioId || null };
          alarms.push(al);
        }
        saveAlarms();
        refreshAlarms();
        return { msg: `alarma ${al.time} guardada`, id: al.id };
      }
      case "alarm_delete": {
        const i = alarms.findIndex((x) => x.id === a.id);
        if (i < 0) throw new Error("la alarma no existe");
        alarms.splice(i, 1);
        saveAlarms();
        refreshAlarms();
        return { msg: "alarma borrada" };
      }
      default:
        throw new Error("orden desconocida: " + cmd.type);
    }
  }

  async function pullCommands() {
    const { commands } = await (await api("inbox")).json();
    if (!commands.length) return 0;
    const results = [];
    let gallery = false, aud = false;
    for (const cmd of commands) {
      try {
        const r = await apply(cmd);
        gallery ||= r.gallery; aud ||= r.audios;
        results.push({ id: cmd.id, tipo: cmd.type, ok: true, resultado: r.msg, nuevoId: r.id });
      } catch (e) {
        results.push({ id: cmd.id, tipo: cmd.type, ok: false, resultado: String(e?.message || e) });
      }
    }
    await api("ack", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: commands.map((c) => c.id), results }) });
    if (aud) await refreshAudios();
    if (gallery) await refreshGallery();
    const ok = results.filter((r) => r.ok).length;
    toast(`Claude: ${ok} cambio${ok === 1 ? "" : "s"} aplicado${ok === 1 ? "" : "s"}` + (ok < results.length ? ` · ${results.length - ok} con error` : ""), 3500);
    return results.length;
  }

  /* ---------- subir fotos y estado ---------- */

  const sigOf = (p) => `${p.rendered?.size || 0}|${p.blob?.size || 0}|${p.text}|${p.style}`;

  async function smallJpeg(blob) {
    const img = await loadImage(blob);
    try {
      const k = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement("canvas");
      c.width = Math.round(img.naturalWidth * k);
      c.height = Math.round(img.naturalHeight * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      return await new Promise((r) => c.toBlob(r, "image/jpeg", 0.85));
    } finally { URL.revokeObjectURL(img.src); }
  }

  async function syncPhotos(list) {
    const up = store.get("linkUp", {});
    const remote = new Set((await (await api("photos")).json()).photos.map((p) => p.id));
    const local = new Set(list.map((p) => p.id));
    for (const id of remote) if (!local.has(id)) { await api("photo", { method: "DELETE" }, "&id=" + id).catch(() => {}); delete up[id]; }
    let n = 0;
    for (const p of list) {
      const s = sigOf(p);
      if (up[p.id] === s && remote.has(p.id)) continue;
      const jpg = await smallJpeg(p.rendered || p.blob).catch(() => null);
      if (!jpg) continue;
      await api("photo", { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: jpg }, "&id=" + p.id);
      up[p.id] = s;
      store.set("linkUp", up);
      n++;
      status(`Subiendo fotos… ${n}`);
    }
    store.set("linkUp", up);
  }

  const durCache = store.get("linkDur", {});
  function audioDuration(rec) {
    if (rec.end) return Promise.resolve(+(rec.end - (rec.start || 0)).toFixed(1));
    if (durCache[rec.id]) return Promise.resolve(durCache[rec.id]);
    return new Promise((res) => {
      const a = new Audio();
      const u = URL.createObjectURL(rec.blob);
      const done = (d) => { URL.revokeObjectURL(u); if (d) { durCache[rec.id] = d; store.set("linkDur", durCache); } res(d || null); };
      a.preload = "metadata";
      a.onloadedmetadata = () => done(isFinite(a.duration) ? +a.duration.toFixed(1) : null);
      a.onerror = () => done(null);
      setTimeout(() => done(null), 4000);
      a.src = u;
    });
  }

  async function buildState(ph) {
    const [media, au, pr] = await Promise.all([DB.all("media"), DB.all("audios"), DB.all("projects")]);
    const reels = pr.sort((a, b) => b.updated - a.updated);
    return {
      app: "mog",
      sig: settings.sig || null,
      photos: ph.map((p) => ({ id: p.id, text: p.text || "", estilo: p.style, conFrase: !!p.rendered, audioId: p.audioId || null, creada: new Date(p.created).toISOString().slice(0, 10) })),
      videos: media.sort((a, b) => b.created - a.created).map((m) => ({ id: m.id, nombre: m.name, duracion: +(m.duration || 0).toFixed(1), ancho: m.w, alto: m.h, thumb: m.thumb })),
      audios: await Promise.all(au.sort((a, b) => b.created - a.created).map(async (a) => ({ id: a.id, nombre: a.name, duracion: await audioDuration(a), deVideo: !!a.fromVideo }))),
      reels: reels.map((r, i) => ({
        id: r.id, name: r.name, format: r.format, duration: +(r.duration || 0).toFixed(1), updated: new Date(r.updated).toISOString(),
        thumb: i < 12 ? r.thumb || null : null,
        clips: (r.clips || []).map((c) => ({ tipo: c.kind, id: c.src, ...(c.kind === "photo" ? { duracion: c.dur } : { inicio: c.trimStart, fin: c.trimEnd, velocidad: c.speed }), transicion: c.trans, filtro: c.filter })),
        texts: (r.texts || []).map((t) => ({ texto: t.text, inicio: +t.start.toFixed(2), fin: +t.end.toFixed(2), estilo: t.style })),
        audios: (r.audios || []).map((a) => ({ id: a.ref, origen: a.src, inicio: a.start, duracion: a.dur })),
      })),
      alarms: alarms.map((a) => ({ id: a.id, hora: a.time, dias: a.days, mensaje: a.text, activa: a.on !== false, photoId: a.photoId || null, audioId: a.audioId || null })),
    };
  }

  async function sync(manual = false) {
    if (!parse(url) || busy) return;
    if (!navigator.onLine) { if (manual) toast("Sin internet"); return; }
    busy = true;
    try {
      status("Sincronizando…");
      await pullCommands();
      const ph = (await DB.all("photos")).sort((a, b) => b.created - a.created);
      await syncPhotos(ph);
      const s = JSON.stringify(await buildState(ph));
      if (s !== lastState || manual || Date.now() - lastOk > 600000) {
        await api("state", { method: "POST", headers: { "Content-Type": "application/json" }, body: s });
        lastState = s;
      }
      lastOk = Date.now();
      status(`Conectado ✓ · última sincronización ${new Date().toLocaleTimeString("es", { hour: "2-digit", minute: "2-digit" })}`);
      if (manual) toast("Sincronizado con Claude ✓");
    } catch (e) {
      console.warn("conector:", e);
      status("No se pudo sincronizar: " + (e?.message || e));
      if (manual) toast("Conector: " + (e?.message || e), 3500);
    } finally { busy = false; }
  }

  /* ---------- Ajustes ---------- */

  const input = $("#linkInput");
  if (input) {
    input.value = url;
    status(url ? "Conectando…" : "Sin conectar. Pega aquí tu enlace privado del conector.");
    input.addEventListener("change", () => {
      const v = input.value.trim();
      if (v && !parse(v)) { toast("Ese enlace no es válido (debe terminar en /mcp/<clave>)", 3500); return; }
      url = v;
      store.set(KEY, v);
      lastState = "";
      if (v) sync(true); else status("Desconectado.");
    });
    $("#linkSync").addEventListener("click", () => (parse(url) ? sync(true) : toast("Primero pega el enlace del conector")));
  }

  setTimeout(() => sync(), 2500);
  setInterval(() => { if (!document.hidden) sync(); }, 30000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) sync(); });
  window.addEventListener("online", () => sync());
})();
