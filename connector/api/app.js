// API para la app Mog (teléfono): sube su estado y sus fotos, y recoge las órdenes que dejó Claude.
import { authorized, readBytes, readJSON, writeJSON, writeBytes, remove, inbox, listAll } from "../lib/store.js";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const safeId = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(s);

async function handle(request) {
  const url = new URL(request.url);
  const token = url.searchParams.get("token") || (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!authorized(token)) return json({ error: "no autorizado" }, 401);
  const op = url.searchParams.get("op") || "ping";
  const m = request.method;

  if (op === "ping") return json({ ok: true, time: new Date().toISOString() });

  // órdenes pendientes que dejó Claude
  if (op === "inbox" && m === "GET") return json({ commands: await inbox() });
  if (op === "ack" && m === "POST") {
    const { ids = [], results = [] } = await request.json();
    await remove(ids.filter(safeId).map((id) => `inbox/${id}.json`));
    if (results.length) {
      const log = (await readJSON("results.json").catch(() => null)) || [];
      log.unshift(...results.slice(0, 50).map((r) => ({ ...r, at: new Date().toISOString() })));
      await writeJSON("results.json", log.slice(0, 60));
    }
    return json({ ok: true });
  }

  // estado completo de la app (fotos, videos, audios, reels, alarmas)
  if (op === "state" && m === "POST") {
    const st = await request.json();
    st.synced = new Date().toISOString();
    await writeJSON("state.json", st);
    return json({ ok: true });
  }

  // fotos: la app sube una copia liviana (máx. 1280 px) para que Claude pueda verlas
  if (op === "photos" && m === "GET") {
    const blobs = await listAll("photos/");
    return json({ photos: blobs.map((b) => ({ id: b.pathname.slice(7).replace(/\.jpg$/, ""), size: b.size })) });
  }
  if (op === "photo") {
    const id = url.searchParams.get("id");
    if (!safeId(id)) return json({ error: "id inválido" }, 400);
    if (m === "PUT") {
      const buf = await request.arrayBuffer();
      if (buf.byteLength > 4_000_000) return json({ error: "foto muy grande" }, 413);
      await writeBytes(`photos/${id}.jpg`, buf, "image/jpeg");
      return json({ ok: true });
    }
    if (m === "DELETE") { await remove([`photos/${id}.jpg`]); return json({ ok: true }); }
  }

  // archivos que Claude agregó (fotos o audios desde un enlace) para que la app los importe
  if (op === "file" && m === "GET") {
    const p = url.searchParams.get("path") || "";
    if (!/^files\/[A-Za-z0-9_.-]+$/.test(p)) return json({ error: "ruta inválida" }, 400);
    const f = await readBytes(p);
    if (!f) return json({ error: "no existe" }, 404);
    return new Response(f.bytes, { headers: { ...CORS, "Content-Type": f.type || "application/octet-stream" } });
  }
  if (op === "file" && m === "DELETE") {
    const p = url.searchParams.get("path") || "";
    if (/^files\/[A-Za-z0-9_.-]+$/.test(p)) await remove([p]);
    return json({ ok: true });
  }

  return json({ error: "operación desconocida" }, 404);
}

const wrap = async (request) => {
  try { return await handle(request); }
  catch (e) { console.error(e); return json({ error: String(e?.message || e) }, 500); }
};
export const GET = wrap, POST = wrap, PUT = wrap, DELETE = wrap;
export const OPTIONS = () => new Response(null, { status: 204, headers: CORS });
