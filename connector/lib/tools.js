// Herramientas que Claude puede usar sobre Mog.
// Lo que Claude lee viene del último estado que subió la app; lo que crea o cambia queda como orden
// en un buzón y la app lo aplica la próxima vez que se abre con internet.
import { readJSON, readBytes, writeBytes, enqueue, inbox, uid, remove } from "./store.js";

const FORMATS = ["tiktok", "reels", "shorts", "fb", "feed45", "square", "youtube"];
const PHOTO_STYLES = ["bar", "red", "white", "none"];
const TEXT_STYLES = ["karaoke", "box", "bar", "red", "white", "yellow", "neon", "plain"];
const TRANS = ["none", "fade", "black", "slide", "zoom", "flash", "blur", "spin"];
const FILTERS = ["none", "bn", "noir", "vintage", "calido", "frio", "drama", "vivo", "suave", "quemado"];
const MOTIONS = ["none", "in", "out", "left", "right"];

const text = (t) => ({ content: [{ type: "text", text: typeof t === "string" ? t : JSON.stringify(t, null, 1) }] });
const fail = (t) => ({ content: [{ type: "text", text: t }], isError: true });

async function state() {
  const s = await readJSON("state.json").catch(() => null);
  if (!s) throw new Error("Mog todavía no se ha sincronizado. Abre Mog en el teléfono → Ajustes → Conector con Claude, pega el enlace y toca «Sincronizar ahora».");
  return s;
}
const ago = (iso) => {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 1 ? "hace menos de 1 minuto" : m < 60 ? `hace ${m} min` : m < 1440 ? `hace ${Math.round(m / 60)} h` : `hace ${Math.round(m / 1440)} días`;
};
const pendingNote = "Quedó en cola: se aplica cuando Mog esté abierta con internet (se sincroniza sola cada ~30 s). Revisa con mog_pendientes.";

async function fetchFile(url, kind, maxBytes) {
  let u;
  try { u = new URL(url); } catch { throw new Error("enlace inválido"); }
  if (!/^https?:$/.test(u.protocol)) throw new Error("solo enlaces http(s)");
  const r = await fetch(u, { redirect: "follow", signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`no se pudo descargar (${r.status})`);
  const type = (r.headers.get("content-type") || "").split(";")[0].trim();
  if (!type.startsWith(kind + "/")) throw new Error(`el enlace no es ${kind === "image" ? "una imagen" : "un audio"} (${type || "tipo desconocido"})`);
  const buf = await r.arrayBuffer();
  if (buf.byteLength > maxBytes) throw new Error(`archivo muy grande (máx. ${Math.round(maxBytes / 1e6)} MB)`);
  const ext = (type.split("/")[1] || "bin").replace(/[^a-z0-9]/g, "").slice(0, 5) || "bin";
  const path = `files/${uid()}.${ext}`;
  await writeBytes(path, buf, type);
  return path;
}

export const TOOLS = [
  {
    name: "mog_resumen",
    description: "Resumen de la app Mog del usuario (galería de fotos con frases, editor de reels, audios y alarmas): cuántas fotos, videos, audios, reels y alarmas tiene, los más recientes, cuándo se sincronizó y si hay órdenes pendientes. Úsala primero.",
    inputSchema: { type: "object", properties: {} },
    async run() {
      const s = await state();
      const pend = await inbox();
      return text({
        sincronizado: `${s.synced} (${ago(s.synced)})`,
        firma: s.sig || null,
        fotos: s.photos?.length || 0,
        videos: s.videos?.length || 0,
        audios: s.audios?.length || 0,
        reels: s.reels?.length || 0,
        alarmas: s.alarms?.length || 0,
        fotos_recientes: (s.photos || []).slice(0, 6).map((p) => ({ id: p.id, frase: p.text || "" })),
        reels_recientes: (s.reels || []).slice(0, 5).map((r) => ({ id: r.id, nombre: r.name, duracion: r.duration })),
        ordenes_pendientes: pend.length,
      });
    },
  },
  {
    name: "mog_fotos",
    description: "Lista las fotos de la galería de Mog (más recientes primero) con su id, frase, estilo de la frase y audio asignado. Para ver una foto usa mog_ver_foto.",
    inputSchema: { type: "object", properties: { limite: { type: "integer", minimum: 1, maximum: 200, default: 50 }, desde: { type: "integer", minimum: 0, default: 0 }, buscar: { type: "string", description: "Filtra por texto de la frase" } } },
    async run({ limite = 50, desde = 0, buscar }) {
      const s = await state();
      let ps = s.photos || [];
      if (buscar) ps = ps.filter((p) => (p.text || "").toLowerCase().includes(buscar.toLowerCase()));
      return text({ total: ps.length, fotos: ps.slice(desde, desde + limite) });
    },
  },
  {
    name: "mog_ver_foto",
    description: "Muestra la imagen de una foto de Mog (con su frase si ya tiene una) para que puedas verla.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async run({ id }) {
      if (!/^[A-Za-z0-9_-]+$/.test(id)) return fail("id inválido");
      const f = await readBytes(`photos/${id}.jpg`);
      if (!f) return fail("Esa foto todavía no se subió al conector (la app la sube al sincronizar).");
      const s = await state().catch(() => null);
      const meta = s?.photos?.find((p) => p.id === id);
      return { content: [{ type: "image", data: Buffer.from(f.bytes).toString("base64"), mimeType: "image/jpeg" }, { type: "text", text: JSON.stringify(meta || { id }) }] };
    },
  },
  {
    name: "mog_videos",
    description: "Lista los videos importados en Mog (id, nombre, duración en segundos, tamaño) para usarlos en reels.",
    inputSchema: { type: "object", properties: {} },
    async run() { const s = await state(); return text((s.videos || []).map(({ thumb, ...v }) => v)); },
  },
  {
    name: "mog_audios",
    description: "Lista los audios guardados en Mog (canciones, sonidos, audio extraído de videos) con id, nombre y duración.",
    inputSchema: { type: "object", properties: {} },
    async run() { const s = await state(); return text(s.audios || []); },
  },
  {
    name: "mog_reels",
    description: "Lista los reels (proyectos del editor de video) de Mog: id, nombre, formato, duración y fecha.",
    inputSchema: { type: "object", properties: {} },
    async run() { const s = await state(); return text((s.reels || []).map(({ thumb, clips, texts, audios, ...r }) => ({ ...r, clips: clips?.length || 0, textos: texts?.length || 0 }))); },
  },
  {
    name: "mog_ver_reel",
    description: "Detalle de un reel: sus clips (fotos/videos y duración), textos con tiempos y pistas de audio, y su miniatura.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async run({ id }) {
      const s = await state();
      const r = (s.reels || []).find((x) => x.id === id);
      if (!r) return fail("No existe un reel con ese id.");
      const { thumb, ...rest } = r;
      const content = [{ type: "text", text: JSON.stringify(rest, null, 1) }];
      const m = /^data:(image\/\w+);base64,(.+)$/.exec(thumb || "");
      if (m) content.unshift({ type: "image", data: m[2], mimeType: m[1] });
      return { content };
    },
  },
  {
    name: "mog_alarmas",
    description: "Lista las alarmas/recordatorios de Mog: id, hora, días (0=domingo … 6=sábado), mensaje, foto y audio, y si están activas.",
    inputSchema: { type: "object", properties: {} },
    async run() { const s = await state(); return text(s.alarms || []); },
  },
  {
    name: "mog_frase_en_foto",
    description: "Pone (o cambia) la frase de una foto de la galería, al estilo TikTok. Estilos: bar = barra blanca arriba con texto negro; red = foto en blanco y negro con texto rojo al centro; white = texto blanco con borde abajo; none = sin texto. Opcionalmente asigna un audio a la foto.",
    inputSchema: {
      type: "object",
      properties: {
        photoId: { type: "string" },
        frase: { type: "string", maxLength: 300 },
        estilo: { type: "string", enum: PHOTO_STYLES, default: "bar" },
        tamano: { type: "number", minimum: 4, maximum: 14, description: "Tamaño de letra en % del ancho (normal 7)" },
        firma: { type: "boolean", description: "Mostrar la firma del usuario en la esquina" },
        audioId: { type: "string", description: "Audio que suena al abrir la foto (opcional)" },
      },
      required: ["photoId", "frase"],
    },
    async run(a) {
      const cmd = await enqueue("photo_edit", { photoId: a.photoId, text: a.frase, style: a.estilo || "bar", size: a.tamano, sigOn: a.firma, audioId: a.audioId });
      return text(`Orden ${cmd.id} creada. ${pendingNote}`);
    },
  },
  {
    name: "mog_agregar_foto",
    description: "Agrega a la galería de Mog una imagen desde un enlace público (jpg/png/webp, máx. 8 MB), con una frase opcional. Usa solo imágenes que el usuario tenga derecho a usar.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" }, frase: { type: "string", maxLength: 300 }, estilo: { type: "string", enum: PHOTO_STYLES, default: "bar" } },
      required: ["url"],
    },
    async run(a) {
      const path = await fetchFile(a.url, "image", 8e6);
      const cmd = await enqueue("photo_add", { file: path, text: a.frase || "", style: a.estilo || "bar" });
      return text(`Imagen guardada en el conector. Orden ${cmd.id}. ${pendingNote}`);
    },
  },
  {
    name: "mog_agregar_audio",
    description: "Agrega a Mog un audio desde un enlace público (mp3/wav/ogg/m4a, máx. 15 MB). Usa solo audio libre o del usuario.",
    inputSchema: { type: "object", properties: { url: { type: "string" }, nombre: { type: "string", maxLength: 80 } }, required: ["url", "nombre"] },
    async run(a) {
      const path = await fetchFile(a.url, "audio", 15e6);
      const cmd = await enqueue("audio_add", { file: path, name: a.nombre });
      return text(`Audio guardado en el conector. Orden ${cmd.id}. ${pendingNote}`);
    },
  },
  {
    name: "mog_crear_reel",
    description:
      "Crea un reel nuevo en el editor de Mog a partir de fotos y/o videos de la app, con textos y música. " +
      "Los tiempos de los textos son en segundos desde el inicio del reel. Consejo: gancho en los primeros 2 s (y≈0.15), llamado a la acción al final (y≈0.8), " +
      "fotos de 1.5–3 s, transiciones variadas. El usuario lo abre en Mog → Reels para revisarlo y exportarlo (la exportación del video se hace en el teléfono).",
    inputSchema: {
      type: "object",
      properties: {
        nombre: { type: "string", maxLength: 60 },
        formato: { type: "string", enum: FORMATS, default: "tiktok" },
        clips: {
          type: "array", minItems: 1, maxItems: 60,
          items: {
            type: "object",
            properties: {
              photoId: { type: "string" },
              videoId: { type: "string" },
              duracion: { type: "number", minimum: 0.3, maximum: 30, description: "Fotos: segundos en pantalla (por defecto 2.5)" },
              inicio: { type: "number", minimum: 0, description: "Videos: segundo del video donde empieza" },
              fin: { type: "number", minimum: 0, description: "Videos: segundo del video donde termina" },
              velocidad: { type: "number", enum: [0.25, 0.5, 0.75, 1, 1.5, 2, 3] },
              transicion: { type: "string", enum: TRANS, description: "Transición al ENTRAR este clip" },
              filtro: { type: "string", enum: FILTERS },
              movimiento: { type: "string", enum: MOTIONS, description: "Fotos: zoom o paneo" },
              silenciar: { type: "boolean", description: "Videos: quitarles el sonido" },
            },
          },
        },
        textos: {
          type: "array", maxItems: 40,
          items: {
            type: "object",
            properties: {
              texto: { type: "string", maxLength: 200 },
              inicio: { type: "number", minimum: 0 },
              fin: { type: "number", minimum: 0 },
              estilo: { type: "string", enum: TEXT_STYLES, default: "box" },
              y: { type: "number", minimum: 0.03, maximum: 0.97, description: "Altura (0 arriba, 1 abajo)" },
            },
            required: ["texto", "inicio", "fin"],
          },
        },
        audioId: { type: "string", description: "Música de fondo (de mog_audios); se repite hasta el final" },
        volumenMusica: { type: "number", minimum: 0, maximum: 2, default: 0.9 },
      },
      required: ["clips"],
    },
    async run(a) {
      const cmd = await enqueue("reel_create", a);
      return text(`Orden ${cmd.id}: reel «${a.nombre || "Reel de Claude"}». ${pendingNote}`);
    },
  },
  {
    name: "mog_alarma",
    description: "Crea o cambia una alarma/recordatorio de Mog. Sin id crea una nueva. Hora en formato 24 h «HH:MM». Días: 0=domingo, 1=lunes … 6=sábado. Puede mostrar una foto y sonar un audio de Mog.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Para cambiar una alarma existente" },
        hora: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" },
        dias: { type: "array", items: { type: "integer", minimum: 0, maximum: 6 }, minItems: 1 },
        mensaje: { type: "string", maxLength: 120 },
        photoId: { type: "string" },
        audioId: { type: "string" },
        activa: { type: "boolean" },
      },
    },
    async run(a) {
      if (!a.id && !a.hora) return fail("Para una alarma nueva indica la hora.");
      const cmd = await enqueue("alarm_set", a);
      return text(`Orden ${cmd.id} (alarma ${a.hora || ""}). ${pendingNote}`);
    },
  },
  {
    name: "mog_borrar_alarma",
    description: "Borra una alarma de Mog por su id (confirma con el usuario antes).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async run({ id }) {
      const cmd = await enqueue("alarm_delete", { id });
      return text(`Orden ${cmd.id}. ${pendingNote}`);
    },
  },
  {
    name: "mog_pendientes",
    description: "Órdenes que todavía no aplicó la app y el resultado de las últimas aplicadas (para saber si algo salió bien o falló).",
    inputSchema: { type: "object", properties: {} },
    async run() {
      const [pend, res, s] = await Promise.all([inbox(), readJSON("results.json").catch(() => null), readJSON("state.json").catch(() => null)]);
      return text({
        ultima_sincronizacion: s?.synced ? `${s.synced} (${ago(s.synced)})` : "nunca",
        pendientes: pend.map((c) => ({ id: c.id, tipo: c.type, creada: c.created })),
        resultados_recientes: (res || []).slice(0, 15),
      });
    },
  },
  {
    name: "mog_cancelar",
    description: "Cancela una orden que todavía está pendiente.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async run({ id }) {
      if (!/^[A-Za-z0-9_-]+$/.test(id)) return fail("id inválido");
      await remove([`inbox/${id}.json`]);
      return text("Orden cancelada (si aún no se había aplicado).");
    },
  },
];
