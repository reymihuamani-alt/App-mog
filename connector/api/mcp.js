// Servidor MCP (transporte HTTP «streamable», sin sesión) para conectar Mog con Claude.
// URL privada: https://<dominio>/mcp/<clave>
import { authorized } from "../lib/store.js";
import { TOOLS } from "../lib/tools.js";

const INSTRUCTIONS =
  "Mog es la app del usuario para hacer contenido corto: galería de fotos con frases estilo TikTok, editor de reels, audios y alarmas con foto. " +
  "Empieza con mog_resumen. Leer muestra el último estado sincronizado del teléfono; crear o cambiar deja órdenes que la app aplica cuando está abierta con internet. " +
  "Escribe frases y textos en el idioma del usuario (normalmente español latino). No borres nada sin confirmarlo con el usuario.";

const byName = new Map(TOOLS.map((t) => [t.name, t]));
const reply = (id, result) => ({ jsonrpc: "2.0", id, result });
const error = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function dispatch(msg) {
  const { id, method, params = {} } = msg || {};
  const isNote = id === undefined || id === null;
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: params.protocolVersion || "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "mog", title: "Mog", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      });
    case "ping":
      return reply(id, {});
    case "tools/list":
      return reply(id, { tools: TOOLS.map(({ run, ...t }) => t) });
    case "tools/call": {
      const t = byName.get(params.name);
      if (!t) return error(id, -32602, `Herramienta desconocida: ${params.name}`);
      try {
        return reply(id, await t.run(params.arguments || {}));
      } catch (e) {
        return reply(id, { content: [{ type: "text", text: "Error: " + (e?.message || e) }], isError: true });
      }
    }
    case "resources/list": return reply(id, { resources: [] });
    case "prompts/list": return reply(id, { prompts: [] });
    default:
      return isNote ? null : error(id, -32601, `Método no soportado: ${method}`);
  }
}

const H = { "Content-Type": "application/json", "Cache-Control": "no-store" };

export async function POST(request) {
  const token = new URL(request.url).searchParams.get("token");
  if (!authorized(token)) return new Response("No encontrado", { status: 404 });
  let body;
  try { body = await request.json(); }
  catch { return new Response(JSON.stringify(error(null, -32700, "JSON inválido")), { status: 400, headers: H }); }
  const batch = Array.isArray(body);
  const out = (await Promise.all((batch ? body : [body]).map(dispatch))).filter(Boolean);
  if (!out.length) return new Response(null, { status: 202 });
  return new Response(JSON.stringify(batch ? out : out[0]), { status: 200, headers: H });
}

// Sin flujo SSE ni sesiones: el cliente usa solo POST.
export function GET() { return new Response("Usa POST (MCP)", { status: 405, headers: { Allow: "POST" } }); }
export function DELETE() { return new Response(null, { status: 405, headers: { Allow: "POST" } }); }
