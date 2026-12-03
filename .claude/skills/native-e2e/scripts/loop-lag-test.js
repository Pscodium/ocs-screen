// Harness: quanto o loop de captura+encode do clipe bloqueia o event loop do processo (no app, é o
// main do Electron — bloqueado = arrastar janela/widget engasga). Compara o loop "bloqueante"
// (acquireFrameGpuOnly(1000/fps), igual ao transporte) com o "poll" (acquireFrameGpuOnly(0) +
// setTimeout) e o "short" (acquireFrameGpuOnly(SHORT_MS) + setImmediate).
// Uso: ELECTRON_RUN_AS_NODE=1 <electron.exe> loop-lag-test.js [blocking|poll|short|worker] [segundos] [fps]
// Precisa de algo mexendo na tela (monitor 0).
const path = require("path");
const { monitorEventLoopDelay } = require("perf_hooks");
const REPO = process.env.OCS_REPO ?? path.resolve(__dirname, "../../../..");
const addon = require(path.join(REPO, "desktop/native/capture-core/build/Release/capture_core.node"));

const mode = process.argv[2] ?? "blocking";
const seconds = Number(process.argv[3] ?? 8);
const fps = Number(process.argv[4] ?? 60);
const POLL_MS = Number(process.env.POLL_MS ?? 4);

if (!addon.initialize()) throw new Error("initialize falhou");
if (!addon.start(Number(process.env.MONITOR ?? 0))) throw new Error("start falhou");
if (!addon.initEncoderTier("clip", fps, 15_000_000, "h264", true)) throw new Error("initEncoderTier falhou");

let frames = 0, packets = 0, encMs = 0, maxBlockMs = 0;
const blocks = [];
const SHORT_MS = Number(process.env.SHORT_MS ?? 2);
// Sonda: timer de 1ms — atraso entre o agendado e o disparado = quanto o loop segurou a thread.
const h = monitorEventLoopDelay({ resolution: 1 });
h.enable();
let probeLate = [];
let last = performance.now();
const probe = setInterval(() => {
  const now = performance.now();
  probeLate.push(now - last);
  last = now;
}, 1);

const t0 = Date.now();
let stop = false;
const kf = setInterval(() => addon.forceKeyframe("clip"), 2000);

function step(timeoutMs) {
  const t = performance.now();
  const f = addon.acquireFrameGpuOnly(timeoutMs);
  if (f && f.ok) {
    frames++;
    const e0 = performance.now();
    packets += addon.encodeCurrentFrameTier("clip").length;
    encMs += performance.now() - e0;
  } else {
    addon.encodePendingKeyframe("clip");
  }
  const b = performance.now() - t;
  blocks.push(b);
  maxBlockMs = Math.max(maxBlockMs, b);
}

function loopBlocking() {
  if (stop) return;
  step(Math.round(1000 / fps));
  setImmediate(loopBlocking);
}
function loopPoll() {
  if (stop) return;
  step(0);
  setTimeout(loopPoll, POLL_MS);
}
function loopShort() {
  if (stop) return;
  step(SHORT_MS);
  setImmediate(loopShort);
}
// "worker": acquire+encode numa worker_thread (mesmo addon, mesmo estado global do processo) —
// a thread principal só recebe os pacotes.
let worker = null;
function startWorker() {
  const { Worker } = require("worker_threads");
  const addonPath = path.join(REPO, "desktop/native/capture-core/build/Release/capture_core.node");
  worker = new Worker(
    `const { parentPort, workerData } = require("worker_threads");
     const addon = require(workerData.addonPath);
     let stop = false;
     parentPort.on("message", (m) => { if (m === "stop") stop = true; });
     function loop() {
       if (stop) { parentPort.postMessage({ done: true }); return; }
       const f = addon.acquireFrameGpuOnly(workerData.timeoutMs);
       const ptsUs = addon.nowUs();
       const packets = f && f.ok ? addon.encodeCurrentFrameTier("clip") : addon.encodePendingKeyframe("clip");
       if (packets.length || (f && f.ok)) parentPort.postMessage({ ok: !!(f && f.ok), packets, ptsUs });
       setImmediate(loop);
     }
     loop();`,
    { eval: true, workerData: { addonPath, timeoutMs: Math.round(1000 / fps) } },
  );
  worker.on("message", (m) => {
    if (m.done) return;
    if (m.ok) frames++;
    packets += m.packets.length;
  });
  worker.on("error", (e) => console.error("worker:", e));
}
if (mode === "idle") {} else if (mode === "worker") startWorker();
else (mode === "poll" ? loopPoll : mode === "short" ? loopShort : loopBlocking)();

setTimeout(() => {
  stop = true;
  worker?.postMessage("stop");
  clearInterval(probe);
  clearInterval(kf);
  h.disable();
  const s = probeLate.slice(50).sort((a, b) => a - b);
  const pct = (p) => s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(1);
  console.log(
    JSON.stringify({
      mode,
      pollMs: mode === "poll" ? POLL_MS : null,
      capturedFps: +(frames / seconds).toFixed(1),
      packetsPerSec: +(packets / seconds).toFixed(1),
      encodeMsAvg: +(encMs / Math.max(1, frames)).toFixed(2),
      maxBlockMs: +maxBlockMs.toFixed(1),
      // quanto cada volta do loop segura a thread (é o que trava o arrastar no app)
      blockP50Ms: blocks.length === 0 ? null : +[...blocks].sort((a, b) => a - b)[Math.floor(blocks.length * 0.5)].toFixed(2),
      blockP99Ms: blocks.length === 0 ? null : +[...blocks].sort((a, b) => a - b)[Math.floor(blocks.length * 0.99)].toFixed(2),
      cpuMsPerSec: +((process.cpuUsage().user + process.cpuUsage().system) / 1000 / seconds).toFixed(0),
      // intervalo real do timer de 1ms (ideal ~1-2ms; alto = thread presa)
      timerGapP50: pct(0.5),
      timerGapP95: pct(0.95),
      timerGapP99: pct(0.99),
      eventLoopDelayP99Ms: +(h.percentile(99) / 1e6).toFixed(1),
    }),
  );
  setTimeout(() => {
    addon.destroyEncoderTier("clip");
    addon.stop();
    process.exit(0);
  }, 100);
}, seconds * 1000);
