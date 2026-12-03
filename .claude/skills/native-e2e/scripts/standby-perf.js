// Mede o custo do "clipe sem transmissão" na thread principal do app (a que processa arrastar
// janela): abre o app real, liga/desliga o standby, e no processo main mede por N segundos
// - gaps de uma sonda setImmediate (p99/max, nº de travadas >8ms/>16ms) — thread presa = arrastar engasga;
// e confere se o seletor ainda lista todos os monitores e se o clipe salva.
// Uso: NODE_PATH=<scratch>/node_modules node standby-perf.js [on|off|live] [segundos]
// A config do clipe fica no userData do app real — o script devolve enabled/recordWithoutStream
// pro que estava antes no fim.
const path = require("path");
const fs = require("fs");
const { _electron } = require("playwright-core");
const REPO = process.env.OCS_REPO ?? path.resolve(__dirname, "../../../..");
const DESKTOP = path.join(REPO, "desktop");
const mode = process.argv[2] ?? "on";
const seconds = Number(process.argv[3] ?? 10);

(async () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "ELECTRON_RUN_AS_NODE" && k !== "ELECTRON_RENDERER_URL"));
  const app = await _electron.launch({ executablePath: path.join(DESKTOP, "node_modules/electron/dist/electron.exe"), args: [DESKTOP], env });
  const log = [];
  app.process().on("exit", (code, signal) => console.log("host exit:", code, signal));
  const collect = (d) =>
    d.toString().split(/\r?\n/).forEach((l) => {
      if (process.env.VERBOSE !== "all" && !/\[clip|capture-core|uncaught|Error/.test(l)) return;
      log.push(l);
      if (process.env.VERBOSE) console.log("host:", l);
    });
  app.process().stdout.on("data", collect);
  app.process().stderr.on("data", collect);
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  // TAB=<n>: sai da aba Transmitir (o seletor relista telas periodicamente nela).
  if (process.env.TAB) await win.click(`.nav-tab >> nth=${process.env.TAB}`).catch(() => {});
  const before =(await win.evaluate(() => window.screenshare.clip.getStatus())).settings;
  await win.evaluate((on) => window.screenshare.clip.updateSettings({ enabled: on, recordWithoutStream: on }), mode === "on");
  // live: transmissão nativa no ar (sem espectador) — mede o loop do transporte (LiveCard).
  // Precisa do backend em BACKEND (ver SKILL.md §2). CLIP=1 liga o clipe junto.
  if (mode === "live") {
    const BACKEND = process.env.BACKEND ?? "http://127.0.0.1:4100";
    await win.evaluate((o) => window.screenshare.clip.updateSettings({ enabled: o.on, recordWithoutStream: o.on && o.standby }), { on: process.env.CLIP === "1", standby: process.env.STANDBY === "1" });
    const room = await (
      await fetch(`${BACKEND}/rooms`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settings: { resolution: "1080p", fps: 60, quality: "high" }, nativeMode: true }),
      })
    ).json();
    const ok = await win.evaluate(
      (args) => window.screenshare.nativeTransport.start(args),
      { roomId: room.roomId, backendUrl: BACKEND, monitorIndex: 0, targetFps: 60, bitrateBps: 12_000_000, stunUrls: [], showCursor: true, codec: "h264" },
    );
    console.log("host start:", ok);
  }
  // Standby sobe uns segundos depois (agendado) — espera gravar.
  await new Promise((r) => setTimeout(r, 12000));
  const status = await win.evaluate(() => window.screenshare.clip.getStatus());

  const m = await app.evaluate(async (_electron, secs) => {
    const perf = globalThis.performance;
    // Sonda com setImmediate (não depende da resolução de timer do Windows): cada volta mede quanto
    // a thread ficou sem rodar a próxima tarefa — gap grande = algo segurou a thread principal.
    const gaps = [];
    let last = perf.now();
    let stop = false;
    await new Promise((resolveProbe) => {
      const spin = () => {
        const n = perf.now();
        gaps.push(n - last);
        last = n;
        if (stop) return resolveProbe();
        setImmediate(spin);
      };
      setTimeout(() => (stop = true), secs * 1000);
      spin();
    });
    gaps.sort((a, b) => a - b);
    const q = (p) => +gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * p))].toFixed(1);
    const over = (ms) => gaps.filter((g) => g > ms).length;
    return { gapP99Ms: q(0.99), gapP999Ms: q(0.999), gapMaxMs: q(1), stallsOver8ms: over(8), stallsOver16ms: over(16), ticks: gaps.length };
  }, seconds);

  // Seletor: telas listadas (com standby ativo o Chromium só via "Tela cheia" antes do fix).
  const screens = await win.evaluate(async () => (await window.screenshare.capture.listSources({ screensOnly: false })).filter((s) => s.type === "screen").map((s) => s.name));
  // STANDBY=1 (com CLIP=1): standby ligado — salva um clipe DURANTE a transmissão, encerra e confere
  // que o standby volta a gravar sozinho.
  let handoff = null;
  if (mode === "live" && process.env.STANDBY === "1") {
    const during = await win.evaluate(() => window.screenshare.clip.save());
    await win.evaluate(() => window.screenshare.nativeTransport.stop());
    await new Promise((r) => setTimeout(r, 6000));
    const after = await win.evaluate(() => window.screenshare.clip.getStatus());
    handoff = { savedDuringLive: during, standbyRecordingAfterStop: after.recording, bufferedSecAfterStop: +after.bufferedSec.toFixed(1) };
    console.log(JSON.stringify(handoff));
    if (during) fs.unlinkSync(during);
  } else if (mode === "live") await win.evaluate(() => window.screenshare.nativeTransport.stop()).catch(() => {});
  const statusAfterList = await win.evaluate(() => window.screenshare.clip.getStatus());
  let saved = null;
  if (mode === "on") {
    await new Promise((r) => setTimeout(r, 3000));
    saved = await win.evaluate(() => window.screenshare.clip.save());
    // Troca de qualidade com o standby gravando (recria o encoder do clipe) — já derrubou o app.
    for (const quality of ["standard", "max", "high", before.quality]) {
      await win.evaluate((q) => window.screenshare.clip.updateSettings({ quality: q }), quality);
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  const out = {
    mode,
    recording: status.recording,
    bufferedSec: +status.bufferedSec.toFixed(1),
    bufferedSecAfterList: +statusAfterList.bufferedSec.toFixed(1),
    ...m,
    screens,
    saved: saved ? { path: saved, mb: +(fs.statSync(saved).size / 1e6).toFixed(1) } : null,
  };
  console.log(JSON.stringify(out, null, 1));
  console.log(log.slice(-15).join("\n"));
  await win.evaluate((s) => window.screenshare.clip.updateSettings({ enabled: s.enabled, recordWithoutStream: s.recordWithoutStream }), before);
  if (saved) fs.unlinkSync(saved);
  await app.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
