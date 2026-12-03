// Loop quente da transmissão nativa (captura → encode → envio) numa worker_thread do main.
//
// Medido (2026-12-02, standby-perf.js na skill native-e2e): com o loop na thread principal do
// Electron — a mesma que processa as mensagens da janela — a transmissão no ar dava ~300-550
// travadas >8ms a cada 10s (cada volta segura a thread esperando frame/codificando), e arrastar o
// widget/janela engasgava. Aqui a worker faz o trabalho por frame; o main fica com o controle (sessões,
// AIMD 1x/s, recuperação de TDR, troca de encoder) e recebe só estatísticas/eventos/pacotes do clipe.
//
// Concorrência: o addon serializa toda chamada que toca device/contexto D3D11 num mutex próprio
// (`WithD3d` em addon.cpp), então o main pode criar/destruir encoder enquanto a worker roda.
// Eventos que exigem reconfigurar a captura (TDR, janela redimensionada) PAUSAM a worker até o main
// mandar "resume".
import { Worker } from "worker_threads";

export interface TransportWorkerConfig {
  addonPath: string;
  timeoutMs: number;
  // Origem dos timestamps (relógio QPC do addon) — a mesma do áudio.
  startUs: number;
  // Monitor (DXGI) pra religar a captura num accessLost; null = captura de janela.
  monitorIndex: number | null;
  // OCS_TEST_NO_VIDEO (ver index.ts).
  testNoVideoMode: string | null;
  // OCS_TEST_DEVICE_LOST_S: finge um device-lost N segundos depois de começar.
  testDeviceLostAtMs: number | null;
  // OCS_DUMP_BITSTREAM=1: grava o bitstream do tier "high".
  dumpPath: string | null;
  previewIntervalMs: number;
  previewMaxWidth: number;
}

export interface TransportWorkerStats {
  acquired: number;
  timeouts: number;
  encodedPackets: number;
  emptyEncodeCalls: number;
  sendOk: number;
  // Envios bem-sucedidos dos outros streams (low/compat/keyframe pendente) — só entram na telemetria.
  sendOkOther: number;
  sendFail: number;
  bytes: number;
  lastFrameAt: number;
}

export type TransportWorkerMsg =
  | ({ type: "stats" } & TransportWorkerStats)
  | { type: "event"; event: "deviceLost" | "windowClosed" | "accessLostFatal" }
  | { type: "event"; event: "resized"; width: number; height: number }
  | { type: "clip"; packets: Uint8Array[]; ptsUs: number }
  | { type: "preview"; width: number; height: number; data: Uint8Array };

const SOURCE = `
const { parentPort, workerData: W } = require("worker_threads");
const addon = require(W.addonPath);
addon.registerMmcssThread();
const dump = W.dumpPath ? require("fs").createWriteStream(W.dumpPath) : null;
// sync[0] = main pediu parada; sync[1] = worker dentro de uma volta (chamando o addon).
const sync = new Int32Array(W.sync);
let stopped = false;
let paused = false;
let previewOn = false;
let lastPreview = 0;
let testDeviceLostAt = W.testDeviceLostAtMs;
const zero = () => ({ acquired: 0, timeouts: 0, encodedPackets: 0, emptyEncodeCalls: 0, sendOk: 0, sendOkOther: 0, sendFail: 0, bytes: 0 });
let c = zero();
let lastFrameAt = Date.now();
let lastStats = Date.now();
parentPort.on("message", (m) => {
  if (m === "stop") { stopped = true; dump && dump.end(); }
  else if (m === "resume") { if (paused && !stopped) { paused = false; lastFrameAt = Date.now(); setImmediate(tick); } }
  else if (m === "preview-on") previewOn = true;
  else if (m === "preview-off") previewOn = false;
});
const isTestNoVideo = () =>
  W.testNoVideoMode === "1" ||
  (W.testNoVideoMode === "nvenc" && !addon.isUsingSoftwareEncoder()) ||
  (W.testNoVideoMode === "mft" && addon.isUsingHardwareMft());
function sendOther(tier, packets, ts) {
  for (const p of packets) if (addon.transportSendVideoFrame(tier, p, ts)) c.sendOkOther++;
}
function postClip(packets) {
  if (packets.length > 0) parentPort.postMessage({ type: "clip", packets, ptsUs: addon.nowUs() });
}
function pause(msg) {
  paused = true;
  parentPort.postMessage(msg);
}
function idle() {
  Atomics.store(sync, 1, 0);
  Atomics.notify(sync, 1);
}
function loop() {
  Atomics.store(sync, 1, 1);
  if (Atomics.load(sync, 0) === 1) stopped = true;
  if (stopped || paused) return idle();
  loopBody();
  idle();
}
function loopBody() {
  let f = addon.acquireFrameGpuOnly(W.timeoutMs);
  if (testDeviceLostAt !== null && Date.now() >= testDeviceLostAt) { testDeviceLostAt = null; f = { deviceLost: true }; }
  if (f && f.deviceLost) return pause({ type: "event", event: "deviceLost" });
  if (f && f.windowClosed) return pause({ type: "event", event: "windowClosed" });
  if (f && f.resized) return pause({ type: "event", event: "resized", width: f.width, height: f.height });
  const ts = Math.max(0, Math.round(addon.nowUs() - W.startUs));
  if (f && f.accessLost) {
    addon.stop();
    if (W.monitorIndex === null || !addon.start(W.monitorIndex)) return pause({ type: "event", event: "accessLostFatal" });
  } else if (f && isTestNoVideo()) {
    c.acquired++;
    lastFrameAt = Date.now();
  } else if (f) {
    c.acquired++;
    lastFrameAt = Date.now();
    const high = addon.encodeCurrentFrame();
    const low = addon.encodeCurrentFrameLow();
    if (high.length === 0) c.emptyEncodeCalls++;
    for (const p of high) {
      c.encodedPackets++;
      c.bytes += p.length;
      if (dump) dump.write(p);
      if (addon.transportSendVideoFrame("high", p, ts)) c.sendOk++;
      else c.sendFail++;
    }
    sendOther("low", low, ts);
    // Streams H.264 paralelos (D1): encoder só existe com espectador neles — sem ele volta vazio.
    sendOther("high-h264", addon.encodeCurrentFrameTier("high-h264"), ts);
    sendOther("low-h264", addon.encodeCurrentFrameTier("low-h264"), ts);
    // Clipe — encoder próprio, depois da transmissão pra não atrasar o envio.
    postClip(addon.encodeCurrentFrameTier("clip"));
  } else if (!isTestNoVideo()) {
    c.timeouts++;
    // Tela parada: keyframe pendente (espectador entrou/trocou de tier/pediu) sai mesmo sem frame novo.
    for (const tier of ["high", "low", "high-h264", "low-h264"]) sendOther(tier, addon.encodePendingKeyframe(tier), ts);
    postClip(addon.encodePendingKeyframe("clip"));
  }
  const now = Date.now();
  if (previewOn && now - lastPreview >= W.previewIntervalMs) {
    lastPreview = now;
    const p = addon.capturePreview(W.previewMaxWidth);
    if (p) parentPort.postMessage({ type: "preview", width: p.width, height: p.height, data: p.data });
  }
  if (now - lastStats >= 1000) {
    parentPort.postMessage({ type: "stats", ...c, lastFrameAt });
    c = zero();
    lastStats = now;
  }
}
function tick() {
  loop();
  if (!stopped && !paused) setImmediate(tick);
}
tick();
`;

export interface TransportWorkerHandle {
  worker: Worker;
  // Para a worker e BLOQUEIA até ela sair da volta em andamento (no máximo uma volta: espera de frame
  // + encode). Depois disso ela não toca mais o addon — o main pode destruir captura/encoders.
  // Sem isso a worker seguia numa chamada nativa enquanto o main desmontava o pipeline (crash).
  stopSync(): void;
}

export function startTransportWorker(config: TransportWorkerConfig): TransportWorkerHandle {
  // Worker não passa pelo redirecionamento de asar do require do Electron (ver clipStandby.ts).
  const addonPath = config.addonPath.replace(/app\.asar([\\/])/, "app.asar.unpacked$1");
  const sab = new SharedArrayBuffer(8);
  const sync = new Int32Array(sab);
  const worker = new Worker(SOURCE, { eval: true, workerData: { ...config, addonPath, sync: sab } });
  return {
    worker,
    stopSync() {
      Atomics.store(sync, 0, 1);
      const deadline = Date.now() + 2000;
      while (Atomics.load(sync, 1) === 1 && Date.now() < deadline) Atomics.wait(sync, 1, 1, 50);
      worker.postMessage("stop");
    },
  };
}
