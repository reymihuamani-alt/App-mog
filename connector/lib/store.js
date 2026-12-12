// Almacenamiento privado en Vercel Blob: estado de la app, fotos, buzón de órdenes y archivos.
import { put, list, del, get } from "@vercel/blob";

const P = { access: "private" };

export function authorized(token) {
  const t = process.env.MOG_TOKEN || "";
  if (!t || typeof token !== "string" || token.length !== t.length) return false;
  let d = 0;
  for (let i = 0; i < t.length; i++) d |= t.charCodeAt(i) ^ token.charCodeAt(i);
  return d === 0;
}

export async function readBytes(pathname) {
  const r = await get(pathname, { ...P, useCache: false }).catch(() => null);
  if (!r || r.statusCode !== 200) return null;
  return { bytes: new Uint8Array(await new Response(r.stream).arrayBuffer()), type: r.blob.contentType };
}
export async function readJSON(pathname) {
  const r = await readBytes(pathname);
  return r ? JSON.parse(new TextDecoder().decode(r.bytes)) : null;
}
export function writeJSON(pathname, obj) {
  return put(pathname, JSON.stringify(obj), { ...P, allowOverwrite: true, addRandomSuffix: false, contentType: "application/json" });
}
export function writeBytes(pathname, body, contentType) {
  return put(pathname, body, { ...P, allowOverwrite: true, addRandomSuffix: false, contentType });
}
export async function listAll(prefix) {
  const out = [];
  let cursor;
  do {
    const r = await list({ prefix, cursor, limit: 1000 });
    out.push(...r.blobs);
    cursor = r.hasMore ? r.cursor : undefined;
  } while (cursor);
  return out;
}
export const remove = (paths) => (paths.length ? del(paths) : null);

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// Orden para la app (se aplica cuando Mog se abre con conexión)
export async function enqueue(type, payload) {
  const id = uid();
  const cmd = { id, type, payload, created: new Date().toISOString() };
  await writeJSON(`inbox/${id}.json`, cmd);
  return cmd;
}
export async function inbox() {
  const blobs = await listAll("inbox/");
  const cmds = await Promise.all(blobs.map((b) => readJSON(b.pathname).catch(() => null)));
  return cmds.filter(Boolean).sort((a, b) => a.created.localeCompare(b.created));
}
