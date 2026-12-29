// Downloads the game with a progress bar and runs it.
"use strict";
(async () => {
  const $ = (id) => document.getElementById(id);
  const spanish = navigator.language.startsWith("es");
  const text = spanish ? {
    old: "Este navegador no puede abrir el juego: necesita WebGPU. Probá con la última versión de Chrome, Edge, Firefox o Safari.",
    secure: "El juego solo puede abrirse desde una dirección https.",
    down: "No se pudo descargar el juego. Revisá tu conexión.", broke: "El juego se cerró por un error.", retry: "Reintentar", again: "Jugar de nuevo",
    turn: "Girá el celular para jugar.",
  } : {
    old: "This browser can't open the game: it needs WebGPU. Try the latest version of Chrome, Edge, Firefox or Safari.",
    secure: "The game can only be opened from an https address.",
    down: "The game couldn't be downloaded. Check your connection.", broke: "The game closed because of an error.", retry: "Try again", again: "Play again",
    turn: "Turn your phone to play.",
  };
  const stop = (say, button, more) => {
    $("cover").hidden = false;
    $("bar").hidden = true;
    $("say").textContent = more ? say + "\n\n" + more : say;
    $("again").hidden = !button;
    $("again").textContent = button || "";
    $("again").onclick = () => location.reload();
  };
  if (GAME.orientation) { // Android turns by itself in fullscreen; the others ask the player
    $("turn").textContent = text.turn;
    $("turn").className = GAME.orientation;
    document.addEventListener("fullscreenchange", () => {
      if (document.fullscreenElement && screen.orientation && screen.orientation.lock) screen.orientation.lock(GAME.orientation).catch(() => {});
    });
  }
  if (!isSecureContext) return stop(text.secure);
  if (!navigator.gpu) return stop(text.old);

  let got = 0;
  async function download(name) {
    const r = await fetch(name + "?" + GAME.stamp);
    if (!r.ok) throw new Error(name + ": " + r.status);
    const reader = r.body.getReader(), list = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      list.push(value);
      size += value.length;
      got += value.length;
      $("fill").style.width = Math.min(100, got / GAME.size * 100) + "%";
    }
    let blob = new Blob(list);
    const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
    // some servers already open what's compressed
    if (head[0] === 0x1f && head[1] === 0x8b) return new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    return blob.arrayBuffer();
  }

  const go = new Go();
  let program;
  try {
    const [code, data] = await Promise.all([download("game.wasm.bin"), download("game.data.bin")]);
    engineFiles.unpack(new Uint8Array(data));
    await engineFiles.load(GAME.id);
    program = await WebAssembly.instantiate(code, go.importObject);
  } catch (e) {
    console.error(e);
    return stop(text.down, text.retry, String(e.message || e));
  }
  globalThis.engineMemory = () => program.instance.exports.mem.buffer;
  go.env = { HOME: "/home" };
  if (GAME.debug) { // ?args=-seed 41 -kit&ENGINE_MUTE=1
    for (const [k, v] of new URLSearchParams(location.search)) {
      if (k === "args") go.argv.push(...v.split(" ").filter(Boolean)); else go.env[k] = v;
    }
  }
  let code = 0;
  go.exit = (c) => { code = c; };
  $("cover").hidden = true;
  try { await go.run(program.instance); go._resume = () => {}; /* what comes late, like the sound asking for more */ } catch (e) { console.error(e); code = 2; engineFiles.errors += e; }
  if (code) stop(text.broke, text.again, engineFiles.errors.trim().split("\n").slice(0, 12).join("\n"));
  else stop("", text.again);
})();
