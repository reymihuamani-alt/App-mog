# Conector Mog ↔ Claude (MCP)

Servidor MCP pequeño (Vercel Functions + Vercel Blob **privado**) que conecta la app Mog con Claude.

- `api/mcp.js` — servidor MCP (HTTP «streamable», sin sesiones). URL privada: `https://<dominio>/mcp/<clave>`.
- `api/app.js` — API para la app: la app sube su estado y una copia liviana de las fotos (máx. 1280 px),
  y recoge las órdenes que dejó Claude. URL: `https://<dominio>/app/<clave>?op=…`.
- `lib/tools.js` — herramientas: `mog_resumen`, `mog_fotos`, `mog_ver_foto`, `mog_videos`, `mog_audios`, `mog_reels`,
  `mog_ver_reel`, `mog_alarmas`, `mog_frase_en_foto`, `mog_agregar_foto`, `mog_agregar_audio`, `mog_crear_reel`,
  `mog_alarma`, `mog_borrar_alarma`, `mog_pendientes`, `mog_cancelar`.

Cómo funciona: Claude lee el último estado que subió el teléfono; lo que crea o cambia queda como orden en el
buzón (`inbox/`) y la app lo aplica cuando está abierta con internet (`link.js`, cada 30 s). Los videos no se suben.

Variables de entorno: `MOG_TOKEN` (la clave del enlace) y `BLOB_READ_WRITE_TOKEN` (la crea Vercel al conectar el Blob).
Para cambiar la clave: cambia `MOG_TOKEN` en Vercel, vuelve a desplegar y pega el enlace nuevo en Mog y en Claude.
