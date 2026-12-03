// Clipe sem transmissão ("Gravar sem transmissão", desligado por padrão).
//
// Com o app aberto e nenhuma transmissão no ar, captura o monitor PRINCIPAL (DXGI) só pro encoder
// do clipe. Quando uma transmissão começa, o standby solta a captura (CaptureCore é singleton) e a
// transmissão assume o clipe (fonte da transmissão); quando ela termina, o standby volta.
//
// Captura + encode rodam numa worker_thread (mesmo addon, mesmo estado global do processo), não na
// thread principal: medido (loop-lag-test.js, skill native-e2e) que o loop na thread principal
// segura ela ~5ms (p50) a ~15ms (p99) a cada volta, o tempo todo — e é a thread que processa as
// mensagens de janela do Electron, então arrastar a janela engasgava. Na worker a principal só
// recebe os pacotes prontos.
import { join } from "path";
import { Worker } from "worker_threads";
import type { ClipAddon, ClipRecorder } from "./clipRecorder";

const STANDBY_FPS = 60;
// Base do modo "standard" sem transmissão (não existe bitrate de transmissão pra copiar).
const STANDBY_BITRATE_BPS = 12_000_000;
const RETRY_MS = 3000;
// Depois de um pedido de transmissão, o start é assíncrono e a transmissão só fica "ativa" no fim
// — nesse intervalo o standby não pega a captura de volta.
const TRANSPORT_START_GRACE_MS = 15_000;

const WORKER_SOURCE = `
const { parentPort, workerData } = require("worker_threads");
const addon = require(workerData.addonPath);
addon.registerMmcssThread();
let stopped = false;
// Miniatura pro seletor de telas (o preview ao vivo do Chromium não pode duplicar o mesmo monitor):
// sai daqui porque usa o contexto do D3D11, que só esta thread toca enquanto o standby grava.
let previewOn = false;
let lastPreview = 0;
parentPort.on("message", (m) => {
  if (m === "stop") stopped = true;
  else if (m === "preview-on") previewOn = true;
  else if (m === "preview-off") previewOn = false;
});
function loop() {
  if (stopped) { parentPort.postMessage({ type: "stopped" }); return; }
  const f = addon.acquireFrameGpuOnly(workerData.timeoutMs);
  if (f && (f.deviceLost || f.accessLost)) {
    parentPort.postMessage({ type: "lost", device: !!f.deviceLost });
    return;
  }
  const ptsUs = addon.nowUs();
  const packets = f ? addon.encodeCurrentFrameTier("clip") : addon.encodePendingKeyframe("clip");
  if (packets.length > 0) parentPort.postMessage({ type: "packets", packets, ptsUs });
  const now = Date.now();
  if (previewOn && now - lastPreview >= workerData.previewIntervalMs) {
    lastPreview = now;
    const p = addon.capturePreview(workerData.previewMaxWidth);
    if (p) parentPort.postMessage({ type: "preview", width: p.width, height: p.height, data: p.data });
  }
  setImmediate(loop);
}
loop();
`;

export interface StandbyAddon {
  start(monitorIndex: number): boolean;
  stop(): void;
  listMonitors(): { index: number; x: number; y: number }[];
  resetCaptureDevice(): boolean;
  capturePreview(maxWidth: number): { width: number; height: number; data: Buffer } | null;
}

export interface StandbyPreview {
  monitorIndex: number;
  width: number;
  height: number;
  data: Uint8Array;
}

// ~15 quadros/s, mesmo ritmo do preview do widget ao vivo (LivePreview.tsx).
const PREVIEW_INTERVAL_MS = 66;
const PREVIEW_MAX_WIDTH = 320;
// Sem pedido do seletor por esse tempo = seletor fechado/escondido — para de gerar miniatura.
const PREVIEW_IDLE_MS = 1000;

export interface ClipStandbyDeps {
  addon: () => (StandbyAddon & ClipAddon) | null;
  addonPath: string;
  recorder: ClipRecorder;
  // Transmissão (nativa ou caminho antigo) usando a captura agora.
  captureBusy: () => boolean;
  // Standby assumiu a captura — o main esquece a janela da última transmissão (nome do arquivo).
  onStart: () => void;
}

type WorkerMsg =
  | { type: "packets"; packets: Uint8Array[]; ptsUs: number }
  | { type: "preview"; width: number; height: number; data: Uint8Array }
  | { type: "lost"; device: boolean }
  | { type: "stopped" };

export class ClipStandby {
  private active = false;
  private worker: Worker | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  // Liga/desliga em série — parar espera a worker sair da chamada nativa antes de soltar a captura.
  private chain: Promise<void> = Promise.resolve();
  private transportRequestedAt = 0;
  // Log 1x/5s do estado do clipe.
  private logTimer: ReturnType<typeof setInterval> | null = null;
  private monitorIndex = 0;
  private preview: StandbyPreview | null = null;
  private previewRequestedAt = 0;
  private previewOn = false;
  private previewIdleTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: ClipStandbyDeps) {}

  get isActive(): boolean {
    return this.active;
  }

  // Seletor pedindo a miniatura ao vivo do monitor gravado (polling ~15/s). Liga a geração na
  // worker sob demanda e desliga sozinho quando os pedidos param.
  requestPreview(): StandbyPreview | null {
    if (!this.active || !this.worker) return null;
    this.previewRequestedAt = Date.now();
    if (!this.previewOn) {
      this.previewOn = true;
      this.worker.postMessage("preview-on");
      this.previewIdleTimer = setInterval(() => {
        if (Date.now() - this.previewRequestedAt < PREVIEW_IDLE_MS) return;
        this.stopPreview();
      }, PREVIEW_IDLE_MS);
    }
    return this.preview;
  }

  private stopPreview(): void {
    if (this.previewIdleTimer) clearInterval(this.previewIdleTimer);
    this.previewIdleTimer = null;
    if (this.previewOn) this.worker?.postMessage("preview-off");
    this.previewOn = false;
    this.preview = null;
  }

  // Transmissão vai começar: solta a captura e não volta enquanto ela sobe.
  async beforeTransportStart(): Promise<void> {
    this.transportRequestedAt = Date.now();
    await this.stop();
  }

  schedule(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.sync();
    }, delayMs);
  }

  sync(): Promise<void> {
    this.chain = this.chain.then(
      () => this.syncNow(),
      () => this.syncNow(),
    );
    return this.chain;
  }

  stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.chain = this.chain.then(
      () => this.stopNow(),
      () => this.stopNow(),
    );
    return this.chain;
  }

  // Pausa a captura enquanto o Chromium enumera monitores — com a Desktop Duplication nossa ativa
  // ele não lista cada monitor (ver capture:list-sources no main).
  // Só a captura para: encoder e buffer do clipe ficam (o clipe ganha um trecho parado, não perde
  // o que já gravou).
  withCapturePaused<T>(fn: () => Promise<T>): Promise<T> {
    return this.withWorkerPaused(fn, true);
  }

  // Tudo que mexe no encoder do clipe (criar/destruir — configurações, qualidade) roda com a worker
  // parada: o contexto imediato do D3D11 não é thread-safe, e destruir o encoder enquanto a worker
  // capturava derrubava o app (access violation no driver da NVIDIA, medido no teste).
  async withWorkerPaused<T>(fn: () => Promise<T>, stopCapture = false): Promise<T> {
    let paused = false;
    await this.runInChain(async () => {
      if (!this.active || !this.worker) return;
      await this.stopWorker();
      if (stopCapture) this.deps.addon()?.stop();
      paused = true;
    });
    try {
      return await fn();
    } finally {
      if (paused) void this.runInChain(() => this.resume(stopCapture));
    }
  }

  private async resume(restartCapture: boolean): Promise<void> {
    const addon = this.deps.addon();
    if (!this.active || this.worker || !addon) return;
    const s = this.deps.recorder.getSettings();
    const want = s.enabled && s.recordWithoutStream && !this.deps.captureBusy();
    if (!want || !this.deps.recorder.status().recording) {
      await this.stopNow();
      return;
    }
    if (restartCapture && !addon.start(this.monitorIndex)) {
      await this.stopNow();
      this.schedule(RETRY_MS);
      return;
    }
    this.startWorker();
  }

  private runInChain(fn: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(fn, fn);
    return this.chain;
  }

  private addonPathForWorker(): string {
    // Worker não passa pelo redirecionamento de asar do require do Electron — aponta direto pro
    // app.asar.unpacked (ver asarUnpack no electron-builder.yml).
    return this.deps.addonPath.replace(/app\.asar([\\/])/, "app.asar.unpacked$1");
  }

  // Monitor principal do Windows = o que fica na origem (0,0) da área de trabalho virtual.
  private primaryMonitorIndex(addon: StandbyAddon): number {
    return addon.listMonitors().find((m) => m.x === 0 && m.y === 0)?.index ?? 0;
  }

  private async syncNow(): Promise<void> {
    const addon = this.deps.addon();
    const s = this.deps.recorder.getSettings();
    const want = s.enabled && s.recordWithoutStream && !!addon && !this.deps.captureBusy();
    if (!want || !addon) {
      await this.stopNow();
      return;
    }
    if (this.active) return;
    if (Date.now() - this.transportRequestedAt < TRANSPORT_START_GRACE_MS) {
      this.schedule(RETRY_MS);
      return;
    }
    this.monitorIndex = this.primaryMonitorIndex(addon);
    if (!addon.start(this.monitorIndex)) {
      console.warn("[clip] standby: captura do monitor não iniciou — tentando de novo.");
      this.schedule(RETRY_MS);
      return;
    }
    this.active = true;
    this.deps.onStart();
    this.deps.recorder.onStreamStart(addon, STANDBY_FPS, STANDBY_BITRATE_BPS);
    if (!this.deps.recorder.status().recording) {
      // Encoder não subiu (o erro já foi pro status) — solta a captura.
      await this.stopNow();
      return;
    }
    this.startWorker();
    console.log("[clip] standby: gravando sem transmissão (monitor principal).");
    this.logTimer = setInterval(() => console.log(`[clip] standby: ${this.deps.recorder.takeLogLine()}`), 5000);
  }

  private startWorker(): void {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        addonPath: this.addonPathForWorker(),
        timeoutMs: Math.round(1000 / STANDBY_FPS),
        previewIntervalMs: PREVIEW_INTERVAL_MS,
        previewMaxWidth: PREVIEW_MAX_WIDTH,
      },
    });
    this.worker = worker;
    worker.on("message", (msg: WorkerMsg) => {
      if (worker !== this.worker) return;
      if (msg.type === "preview") {
        this.preview = { monitorIndex: this.monitorIndex, width: msg.width, height: msg.height, data: msg.data };
      } else if (msg.type === "packets") {
        this.deps.recorder.onEncodedPackets(
          msg.packets.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)),
          msg.ptsUs,
        );
      } else if (msg.type === "lost") {
        // TDR / troca de resolução / UAC — recomeça do zero daqui a pouco (buffer antigo se perde).
        console.warn(`[clip] standby: captura perdida (${msg.device ? "device" : "access"}) — reiniciando.`);
        this.chain = this.chain.then(async () => {
          await this.stopNow();
          if (msg.device) this.deps.addon()?.resetCaptureDevice();
          this.schedule(RETRY_MS);
        });
      }
    });
    worker.on("error", (err) => {
      console.error("[clip] standby: worker falhou:", err);
      if (worker === this.worker) void this.stop();
    });
  }

  // Espera a worker sair da chamada nativa em andamento antes de soltar captura/encoder.
  private async stopWorker(): Promise<void> {
    this.stopPreview();
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;
    await new Promise<void>((resolveStop) => {
      worker.once("exit", () => resolveStop());
      worker.on("message", (m: WorkerMsg) => {
        if (m.type === "stopped" || m.type === "lost") void worker.terminate();
      });
      worker.postMessage("stop");
      // Garantia: worker que já saiu do loop (lost/erro) não responde — terminate resolve na hora.
      setTimeout(() => void worker.terminate(), 500);
    });
  }

  private async stopNow(): Promise<void> {
    if (!this.active) return;
    if (this.logTimer) clearInterval(this.logTimer);
    this.logTimer = null;
    await this.stopWorker();
    this.active = false;
    this.deps.recorder.onStreamStop();
    this.deps.addon()?.stop();
    console.log("[clip] standby: parado.");
  }
}
