// Clipe dos últimos N segundos (EXPERIMENTAL — ver docs/planned/CLIP-RECORDER.md).
//
// Peças:
// - vídeo: encoder H.264 PRÓPRIO do clipe (tier "clip" no addon), com keyframe forçado a cada
//   `KEYFRAME_INTERVAL_MS` — o da transmissão tem GOP infinito (latência), e um clipe precisa
//   começar num keyframe. Não mexe no encoder da transmissão;
// - áudio: segunda mixagem no addon (`initClipAudio`), SEM a exclusão do Discord + microfone
//   padrão. Os espectadores continuam ouvindo só a mixagem da transmissão;
// - buffer circular em memória (pacotes já codificados) e mux MP4 em JS (`mp4-muxer`) só na hora de
//   salvar.
//
// Tudo isso só existe com o recurso ligado nas configurações (desligado por padrão) e com uma
// transmissão nativa ativa.
import { app, globalShortcut, nativeImage, Notification } from "electron";
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "fs";
import { copyFile, readdir, rename, stat, unlink, writeFile } from "fs/promises";
import { basename, dirname, join, resolve } from "path";
import { Readable } from "stream";
import { Muxer, StreamTarget } from "mp4-muxer";
import { ClipDiskRing, ringCapacityBytes, type RingSpan } from "./clipDiskRing";
import {
  CLIP_QUALITY_PROFILES,
  DEFAULT_CLIP_SETTINGS,
  clipBitrateBps,
  type ClipFile,
  type ClipSettings,
  type ClipStatus,
} from "../preload/clipTypes";

export type { ClipSettings, ClipStatus };

export interface ClipAddon {
  initEncoderTier(tier: "clip", fps: number, bitrateBps: number, codec: "h264", archival: boolean): boolean;
  destroyEncoderTier(tier: "clip"): void;
  hasEncoderTier(tier: "clip"): boolean;
  encodeCurrentFrameTier(tier: "clip"): Buffer[];
  encodePendingKeyframe(tier: "clip"): Buffer[];
  forceKeyframe(tier: "clip"): void;
  nowUs(): number;
  initClipAudio(includeApps: boolean, includeMic: boolean, denoiseMic: boolean): { ok: boolean; sources: string[] };
  getCaptureSize(): { width: number; height: number };
  getWindowAppName(hwnd: number): string;
  destroyClipAudio(): void;
  pollClipAudioPackets(): { data: Buffer; ptsUs: number }[];
  getClipAudioStats(): { maxArrivalLagMs: number; lateSamples: number; rms: number; sources: string[] };
}

interface VideoSample {
  // Onde o AVCC (tamanho de 4 bytes antes de cada NAL, sem SPS/PPS/AUD) ficou no anel em disco.
  span: RingSpan & { lap: number };
  ptsUs: number;
  key: boolean;
  // avcC do SPS/PPS vigente quando o keyframe saiu (só em keyframe).
  avcC?: Buffer;
  codecString?: string;
  width?: number;
  height?: number;
}

interface AudioSample {
  data: Buffer;
  ptsUs: number;
}

const KEYFRAME_INTERVAL_MS = 2000;
const AUDIO_POLL_MS = 200;
// Cada pacote Opus do mixer = 10ms (ver AudioCaptureCore.cpp kSamplesPerOpusFrame).
const OPUS_FRAME_US = 10_000;
// Lookahead do libopus a 48kHz (OPUS_APPLICATION_AUDIO) — vai no OpusHead pra o player descartar o
// atraso do encoder em vez de usar o padrão de 80ms do muxer.
const OPUS_PRESKIP = 312;

function settingsPath(): string {
  return join(app.getPath("userData"), "clip-settings.json");
}

export function loadClipSettings(): ClipSettings {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(), "utf-8")) as Partial<ClipSettings>;
    return sanitize({ ...DEFAULT_CLIP_SETTINGS, ...raw });
  } catch {
    return { ...DEFAULT_CLIP_SETTINGS };
  }
}

function sanitize(s: Partial<ClipSettings>): ClipSettings {
  const d = DEFAULT_CLIP_SETTINGS;
  return {
    enabled: typeof s.enabled === "boolean" ? s.enabled : d.enabled,
    shortcut: typeof s.shortcut === "string" && s.shortcut.length > 0 && s.shortcut.length < 64 ? s.shortcut : d.shortcut,
    durationSec: s.durationSec === 15 || s.durationSec === 30 || s.durationSec === 60 ? s.durationSec : d.durationSec,
    includeMic: typeof s.includeMic === "boolean" ? s.includeMic : d.includeMic,
    micNoiseSuppression: typeof s.micNoiseSuppression === "boolean" ? s.micNoiseSuppression : d.micNoiseSuppression,
    includeSystemAudio: typeof s.includeSystemAudio === "boolean" ? s.includeSystemAudio : d.includeSystemAudio,
    recordWithoutStream: typeof s.recordWithoutStream === "boolean" ? s.recordWithoutStream : d.recordWithoutStream,
    quality: s.quality === "standard" || s.quality === "high" || s.quality === "max" ? s.quality : d.quality,
  };
}

// ---------- H.264 Annex-B → AVCC ----------

function splitAnnexB(buf: Buffer): Buffer[] {
  const nals: Buffer[] = [];
  let i = 0;
  let start = -1;
  while (i + 2 < buf.length) {
    if (buf[i] === 0 && buf[i + 1] === 0 && (buf[i + 2] === 1 || (buf[i + 2] === 0 && i + 3 < buf.length && buf[i + 3] === 1))) {
      const scLen = buf[i + 2] === 1 ? 3 : 4;
      if (start >= 0) nals.push(buf.subarray(start, i));
      i += scLen;
      start = i;
    } else {
      i++;
    }
  }
  if (start >= 0) nals.push(buf.subarray(start));
  // Zeros finais (trailing_zero_8bits) do NAL anterior a um start code de 4 bytes.
  return nals.map((n) => {
    let end = n.length;
    while (end > 1 && n[end - 1] === 0) end--;
    return n.subarray(0, end);
  }).filter((n) => n.length > 0);
}

// Lê largura/altura do SPS (exp-Golomb) — o muxer precisa no `tkhd`.
class BitReader {
  private pos = 0;
  constructor(private readonly data: Buffer) {}
  bit(): number {
    const byte = this.data[this.pos >> 3] ?? 0;
    const b = (byte >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return b;
  }
  bits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | this.bit();
    return v;
  }
  ue(): number {
    let zeros = 0;
    while (this.bit() === 0 && zeros < 32) zeros++;
    return (1 << zeros) - 1 + this.bits(zeros);
  }
  se(): number {
    const v = this.ue();
    return v & 1 ? (v + 1) / 2 : -(v / 2);
  }
}

function unescapeRbsp(nal: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < nal.length; i++) {
    if (i >= 2 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
    out.push(nal[i]);
  }
  return Buffer.from(out);
}

function parseSpsSize(sps: Buffer): { width: number; height: number } | null {
  try {
    const r = new BitReader(unescapeRbsp(sps.subarray(1)));
    const profile = r.bits(8);
    r.bits(16); // constraint flags + level
    r.ue(); // sps id
    let chroma = 1;
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
      chroma = r.ue();
      if (chroma === 3) r.bit();
      r.ue();
      r.ue();
      r.bit();
      if (r.bit()) {
        for (let i = 0; i < (chroma !== 3 ? 8 : 12); i++) {
          if (r.bit()) {
            const size = i < 6 ? 16 : 64;
            let last = 8;
            let next = 8;
            for (let j = 0; j < size; j++) {
              if (next !== 0) next = (last + r.se() + 256) % 256;
              last = next === 0 ? last : next;
            }
          }
        }
      }
    }
    r.ue(); // log2_max_frame_num
    const pocType = r.ue();
    if (pocType === 0) r.ue();
    else if (pocType === 1) {
      r.bit();
      r.se();
      r.se();
      const n = r.ue();
      for (let i = 0; i < n; i++) r.se();
    }
    r.ue(); // max_num_ref_frames
    r.bit();
    const mbW = r.ue() + 1;
    const mapH = r.ue() + 1;
    const frameMbsOnly = r.bit();
    if (!frameMbsOnly) r.bit();
    r.bit();
    let cropL = 0, cropR = 0, cropT = 0, cropB = 0;
    if (r.bit()) {
      cropL = r.ue();
      cropR = r.ue();
      cropT = r.ue();
      cropB = r.ue();
    }
    const cropUnitX = chroma === 0 ? 1 : 2;
    const cropUnitY = (chroma === 1 ? 2 : 1) * (2 - frameMbsOnly);
    return {
      width: mbW * 16 - (cropL + cropR) * cropUnitX,
      height: (2 - frameMbsOnly) * mapH * 16 - (cropT + cropB) * cropUnitY,
    };
  } catch {
    return null;
  }
}

function buildAvcC(sps: Buffer, pps: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([1, sps[1], sps[2], sps[3], 0xff, 0xe1, (sps.length >> 8) & 0xff, sps.length & 0xff]),
    sps,
    Buffer.from([1, (pps.length >> 8) & 0xff, pps.length & 0xff]),
    pps,
  ]);
}

function opusHead(): Uint8Array {
  const b = Buffer.alloc(19);
  b.write("OpusHead", 0, "ascii");
  b[8] = 1;
  b[9] = 2;
  b.writeUInt16LE(OPUS_PRESKIP, 10);
  b.writeUInt32LE(48000, 12);
  b.writeInt16LE(0, 16);
  b[18] = 0;
  return b;
}

// ---------- gravador ----------

export class ClipRecorder {
  private settings: ClipSettings = loadClipSettings();
  private addon: ClipAddon | null = null;
  private active = false;
  private fps = 60;
  // Bitrate da transmissão (base do modo "standard") e o efetivo do encoder do clipe agora.
  private streamBitrateBps = 0;
  private bitrateBps = 0;
  private video: VideoSample[] = [];
  // Bytes do vídeo do buffer (o anel em disco) — só metadados ficam em `video`.
  private ring = new ClipDiskRing();
  private audio: AudioSample[] = [];
  private lastSps: Buffer | null = null;
  private lastPps: Buffer | null = null;
  private keyframeTimer: ReturnType<typeof setInterval> | null = null;
  private audioTimer: ReturnType<typeof setInterval> | null = null;
  private shortcutRegistered = false;
  private registeredShortcut: string | null = null;
  private audioSources: string[] = [];
  private lastError: string | null = null;
  private saving = false;
  // Ver ClipStatus.otherScreenPreviews — definido pelo main no início.
  otherScreenPreviews = false;
  // Métricas de custo (log 1x/s do loop da transmissão) — quanto o clipe adiciona por frame.
  private encodeMsSum = 0;
  private encodeCalls = 0;

  constructor(
    private readonly onStatus: (status: ClipStatus) => void,
    private readonly onSaved: (path: string) => void,
    // HWND da janela transmitida (null = monitor inteiro) — dá nome ao arquivo do clipe.
    private readonly sourceHwnd: () => number | null = () => null,
  ) {}

  getSettings(): ClipSettings {
    return { ...this.settings };
  }

  status(): ClipStatus {
    const first = this.video[0]?.ptsUs;
    const last = this.video[this.video.length - 1]?.ptsUs;
    return {
      settings: this.getSettings(),
      recording: this.active,
      bufferedSec: first !== undefined && last !== undefined ? Math.min(this.settings.durationSec, (last - first) / 1e6) : 0,
      videoBitrateBps: this.active ? this.bitrateBps : 0,
      shortcutRegistered: this.shortcutRegistered,
      audioSources: this.audioSources,
      lastError: this.lastError,
      otherScreenPreviews: this.otherScreenPreviews,
    };
  }

  // Muda configurações (persistidas). Se a transmissão estiver no ar, aplica na hora.
  updateSettings(patch: Partial<ClipSettings>): ClipStatus {
    const prev = this.settings;
    this.settings = sanitize({ ...prev, ...patch });
    try {
      writeFileSync(settingsPath(), JSON.stringify(this.settings, null, 2));
    } catch (err) {
      console.error("[clip] falha ao salvar configurações:", err);
    }
    if (this.addon) {
      const audioChanged =
        prev.includeMic !== this.settings.includeMic ||
        prev.includeSystemAudio !== this.settings.includeSystemAudio ||
        prev.micNoiseSuppression !== this.settings.micNoiseSuppression;
      if (!this.settings.enabled && this.active) this.stopRecording();
      else if (this.settings.enabled && !this.active) this.startRecording();
      else if (this.active) {
        if (audioChanged) this.restartAudio();
        if (prev.quality !== this.settings.quality) this.onEncodersRestarted();
      }
      if (this.active && prev.shortcut !== this.settings.shortcut) this.registerShortcut();
    }
    this.emit();
    return this.status();
  }

  // Transmissão nativa começou (encoders principais já de pé).
  onStreamStart(addon: ClipAddon, fps: number, bitrateBps: number): void {
    this.addon = addon;
    this.fps = fps;
    this.streamBitrateBps = bitrateBps;
    if (this.settings.enabled) this.startRecording();
  }

  onStreamStop(): void {
    this.stopRecording();
    this.addon = null;
  }

  // Fonte/resolução/device mudaram e os encoders da transmissão nasceram de novo — o do clipe
  // também (NVENC não muda resolução numa sessão). O buffer antigo vai fora: SPS diferente no meio
  // do arquivo não toca direito.
  onEncodersRestarted(): void {
    if (!this.active || !this.addon) return;
    this.addon.destroyEncoderTier("clip");
    this.video = [];
    if (!this.initVideoEncoder()) {
      this.fail("O encoder do clipe não voltou depois da troca de fonte/qualidade — clipe desligado nesta transmissão.");
      return;
    }
    this.addon.forceKeyframe("clip");
    this.emit();
  }

  // Chamado pelo loop da transmissão logo depois de codificar o frame capturado.
  onFrameCaptured(): void {
    if (!this.active || !this.addon) return;
    const t0 = performance.now();
    const ptsUs = this.addon.nowUs();
    for (const packet of this.addon.encodeCurrentFrameTier("clip")) this.pushVideo(packet, ptsUs);
    this.encodeMsSum += performance.now() - t0;
    this.encodeCalls++;
  }

  // Pacotes já codificados fora da thread principal (clipe sem transmissão — ver clipStandby.ts).
  onEncodedPackets(packets: Buffer[], ptsUs: number): void {
    if (!this.active) return;
    for (const packet of packets) this.pushVideo(packet, ptsUs);
  }

  // Tela parada — o keyframe periódico pedido sai mesmo sem frame novo (senão o buffer ficaria
  // sem ponto de início válido).
  onIdle(): void {
    if (!this.active || !this.addon) return;
    const ptsUs = this.addon.nowUs();
    for (const packet of this.addon.encodePendingKeyframe("clip")) this.pushVideo(packet, ptsUs);
  }

  // Resumo pro log 1x/s do loop da transmissão.
  takeLogLine(): string {
    if (!this.active || !this.addon) return "clip=off";
    const encMs = this.encodeCalls ? this.encodeMsSum / this.encodeCalls : 0;
    this.encodeMsSum = 0;
    this.encodeCalls = 0;
    const diskBytes = this.video.reduce((a, s) => a + s.span.len, 0);
    const ramBytes = this.audio.reduce((a, s) => a + s.data.length, 0);
    const st = this.addon.getClipAudioStats();
    return `clip=on clipEncMs=${encMs.toFixed(2)} clipBufDiskMB=${(diskBytes / 1e6).toFixed(1)} clipBufRamMB=${(ramBytes / 1e6).toFixed(1)} clipBufSec=${this.status().bufferedSec.toFixed(1)} clipAudioLate=${st.lateSamples} clipAudioRms=${st.rms.toFixed(4)} clipAudio=[${st.sources.join(",")}]`;
  }

  async saveClip(): Promise<string | null> {
    if (!this.active) {
      this.notify("Clipe indisponível", this.settings.enabled
          ? "Só funciona com uma transmissão ativa (ou ligue \"Gravar sem transmissão\" nas configurações dos clipes)."
          : "Ative os clipes nas configurações.");
      return null;
    }
    if (this.saving) return null;
    this.saving = true;
    try {
      // Pega o que estiver no ar até agora (inclusive áudio ainda não lido).
      this.pollAudio();
      const path = await this.writeMp4();
      // Confirmação = som tocado pelo renderer (pedido do usuário: som em vez de pop-up).
      if (path) this.onSaved(path);
      return path;
    } catch (err) {
      console.error("[clip] falha ao salvar:", err);
      this.notify("Falha ao salvar o clipe", String(err instanceof Error ? err.message : err));
      return null;
    } finally {
      this.saving = false;
    }
  }

  // Só arquivos dentro da pasta de clipes — o renderer não abre/apaga caminho arbitrário.
  isClipPath(path: string): boolean {
    const full = resolve(path);
    return dirname(full).toLowerCase() === resolve(this.clipsDir()).toLowerCase() && full.toLowerCase().endsWith(".mp4");
  }

  async listClips(): Promise<ClipFile[]> {
    const dir = this.clipsDir();
    let names: string[];
    try {
      names = (await readdir(dir)).filter((n) => n.toLowerCase().endsWith(".mp4"));
    } catch {
      return [];
    }
    const files = await Promise.all(
      names.map(async (name) => {
        const path = join(dir, name);
        try {
          const st = await stat(path);
          return { name, path, sizeBytes: st.size, modifiedMs: st.mtimeMs };
        } catch {
          return null;
        }
      }),
    );
    const sorted = files.filter((f): f is NonNullable<typeof f> => f !== null).sort((a, b) => b.modifiedMs - a.modifiedMs);
    return Promise.all(
      sorted.map(async (f) => {
        let thumbnail: string | null = null;
        try {
          const img = await nativeImage.createThumbnailFromPath(f.path, { width: 320, height: 180 });
          if (!img.isEmpty()) thumbnail = img.toDataURL();
        } catch {
          // Sem miniatura do shell — a UI mostra um ícone.
        }
        return { ...f, thumbnail };
      }),
    );
  }

  clipsDir(): string {
    return join(app.getPath("videos"), "OCS Screen");
  }

  // ---------- editor (aba "Clipes") ----------

  // Handler do esquema `ocs-clip://clips/<nome>` — o <video> do editor busca por Range (seek),
  // então responde 206 com o trecho pedido. Só arquivos .mp4 direto na pasta de clipes.
  async serveClip(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const name = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    const path = join(this.clipsDir(), name);
    if (!name || basename(name) !== name || !this.isClipPath(path)) return new Response(null, { status: 404 });
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch {
      return new Response(null, { status: 404 });
    }
    const headers: Record<string, string> = {
      "Content-Type": "video/mp4",
      "Accept-Ranges": "bytes",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-cache",
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
    let start = 0;
    let end = size - 1;
    let status = 200;
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), size - 1);
      } else {
        start = Math.max(0, size - Number(range[2])); // "bytes=-N" = últimos N bytes
      }
      if (start > end || start >= size) {
        return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
      }
      status = 206;
      headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    }
    headers["Content-Length"] = String(end - start + 1);
    if (request.method === "HEAD" || size === 0) return new Response(null, { status, headers });
    const body = Readable.toWeb(createReadStream(path, { start, end })) as unknown as ReadableStream<Uint8Array>;
    return new Response(body, { status, headers });
  }

  // "Origem" do clipe: app da janela transmitida, ou — transmitindo o monitor — o app em primeiro
  // plano na hora de salvar (o jogo, normalmente). Sem nada útil: "Clipe".
  private sourceName(): string {
    let name = "";
    try {
      name = this.addon?.getWindowAppName(this.sourceHwnd() ?? 0)?.trim() ?? "";
    } catch {
      // addon antigo / janela sumiu
    }
    return name || "Clipe";
  }

  // Nome livre vindo da UI → nome de arquivo seguro e único na pasta de clipes.
  private uniqueClipPath(rawName: string, exceptPath?: string): string {
    const base =
      rawName
        .replace(/\.mp4$/i, "")
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, "")
        .replace(/[. ]+$/, "")
        .trim()
        .slice(0, 120) || "Clipe";
    const dir = this.clipsDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    for (let i = 1; ; i++) {
      const path = join(dir, i === 1 ? `${base}.mp4` : `${base} (${i}).mp4`);
      if (path === exceptPath || !existsSync(path)) return path;
    }
  }

  // Clipe editado (cortado no renderer, ver services/clipEditor.ts) salvo como arquivo NOVO —
  // o original fica intacto.
  async saveEditedClip(name: string, data: Uint8Array): Promise<string> {
    const path = this.uniqueClipPath(name);
    await writeFile(path, data);
    console.log(`[clip] editado salvo ${path} (${(data.byteLength / 1e6).toFixed(1)} MB).`);
    return path;
  }

  // Cópia sem corte (nada pra recodificar).
  async duplicateClip(sourcePath: string, name: string): Promise<string> {
    const path = this.uniqueClipPath(name);
    await copyFile(sourcePath, path);
    return path;
  }

  async renameClip(sourcePath: string, name: string): Promise<string> {
    const path = this.uniqueClipPath(name, resolve(sourcePath));
    if (path !== resolve(sourcePath)) await rename(sourcePath, path);
    return path;
  }

  // ---------- interno ----------

  private startRecording(): void {
    if (!this.addon || this.active) return;
    this.lastError = null;
    this.video = [];
    this.audio = [];
    this.lastSps = this.lastPps = null;
    if (!this.initVideoEncoder()) {
      this.fail("Não foi possível criar o encoder H.264 do clipe (limite de sessões do NVENC ou GPU sem suporte).");
      return;
    }
    this.active = true;
    this.addon.forceKeyframe("clip");
    this.keyframeTimer = setInterval(() => this.addon?.forceKeyframe("clip"), KEYFRAME_INTERVAL_MS);
    this.restartAudio();
    this.audioTimer = setInterval(() => this.pollAudio(), AUDIO_POLL_MS);
    this.registerShortcut();
    console.log(`[clip] gravando buffer de ${this.settings.durationSec}s (${this.fps}fps, ${(this.bitrateBps / 1e6).toFixed(1)}Mbps, áudio=[${this.audioSources.join(",")}]).`);
    this.emit();
  }

  private stopRecording(): void {
    if (this.keyframeTimer) clearInterval(this.keyframeTimer);
    if (this.audioTimer) clearInterval(this.audioTimer);
    this.keyframeTimer = this.audioTimer = null;
    if (this.registeredShortcut) globalShortcut.unregister(this.registeredShortcut);
    this.registeredShortcut = null;
    this.shortcutRegistered = false;
    if (this.addon) {
      this.addon.destroyEncoderTier("clip");
      this.addon.destroyClipAudio();
    }
    this.audioSources = [];
    this.video = [];
    this.audio = [];
    this.ring.close();
    const wasActive = this.active;
    this.active = false;
    if (wasActive) this.emit();
  }

  // Bitrate pela qualidade escolhida + resolução atual da captura; modo gravação no NVENC nas
  // qualidades "high"/"max" (ver CLIP_QUALITY_PROFILES).
  private initVideoEncoder(): boolean {
    if (!this.addon) return false;
    const { width, height } = this.addon.getCaptureSize();
    const quality = this.settings.quality;
    this.bitrateBps = clipBitrateBps(quality, width, height, this.fps, this.streamBitrateBps);
    const ok = this.addon.initEncoderTier("clip", this.fps, this.bitrateBps, "h264", CLIP_QUALITY_PROFILES[quality].archival);
    if (ok) this.ring.reset(ringCapacityBytes(this.bitrateBps, this.settings.durationSec));
    console.log(`[clip] encoder ${ok ? "ok" : "FALHOU"}: ${width}x${height}@${this.fps} qualidade=${quality} ${(this.bitrateBps / 1e6).toFixed(1)}Mbps`);
    return ok;
  }

  private restartAudio(): void {
    if (!this.addon) return;
    this.addon.destroyClipAudio();
    this.audio = [];
    this.audioSources = [];
    if (!this.settings.includeMic && !this.settings.includeSystemAudio) return;
    const result = this.addon.initClipAudio(this.settings.includeSystemAudio, this.settings.includeMic, this.settings.micNoiseSuppression);
    if (!result.ok) {
      console.warn("[clip] mixagem de áudio do clipe não iniciou — clipe sai sem som.");
      return;
    }
    this.audioSources = result.sources;
  }

  private registerShortcut(): void {
    if (this.registeredShortcut) globalShortcut.unregister(this.registeredShortcut);
    this.registeredShortcut = null;
    this.shortcutRegistered = false;
    try {
      if (globalShortcut.register(this.settings.shortcut, () => void this.saveClip())) {
        this.registeredShortcut = this.settings.shortcut;
        this.shortcutRegistered = true;
      } else {
        this.lastError = `O atalho ${this.settings.shortcut} já é usado por outro programa — escolha outro.`;
      }
    } catch {
      this.lastError = `Atalho inválido: ${this.settings.shortcut}`;
    }
  }

  private fail(message: string): void {
    console.warn(`[clip] ${message}`);
    this.stopRecording();
    this.lastError = message;
    this.emit();
  }

  private emit(): void {
    this.onStatus(this.status());
  }

  private pushVideo(packet: Buffer, ptsUs: number): void {
    const nals = splitAnnexB(packet);
    const keep: Buffer[] = [];
    let key = false;
    for (const nal of nals) {
      const type = nal[0] & 0x1f;
      if (type === 7) this.lastSps = Buffer.from(nal);
      else if (type === 8) this.lastPps = Buffer.from(nal);
      else if (type === 9) continue;
      else {
        if (type === 5) key = true;
        keep.push(nal);
      }
    }
    if (keep.length === 0) return;
    const parts: Buffer[] = [];
    for (const nal of keep) {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(nal.length);
      parts.push(len, nal);
    }
    if (key ? !this.lastSps || !this.lastPps : this.video.length === 0) return; // buffer sempre começa num keyframe
    const sample: VideoSample = { span: this.ring.write(Buffer.concat(parts)), ptsUs, key };
    if (key) {
      const size = parseSpsSize(this.lastSps!);
      sample.avcC = buildAvcC(this.lastSps!, this.lastPps!);
      sample.codecString = `avc1.${[1, 2, 3].map((i) => this.lastSps![i].toString(16).padStart(2, "0")).join("")}`;
      sample.width = size?.width;
      sample.height = size?.height;
    }
    this.video.push(sample);
    this.dropOverwritten();
    this.trim();
  }

  private pollAudio(): void {
    if (!this.addon || !this.active) return;
    for (const p of this.addon.pollClipAudioPackets()) this.audio.push({ data: p.data, ptsUs: p.ptsUs });
    this.trim();
  }

  // Anel deu a volta por cima das amostras mais velhas (bitrate acima do previsto): descarta elas e
  // recomeça no próximo keyframe.
  private dropOverwritten(): void {
    let i = 0;
    while (i < this.video.length && !this.ring.intact(this.video[i].span)) i++;
    if (i === 0) return;
    while (i < this.video.length && !this.video[i].key) i++;
    this.video.splice(0, i);
  }

  // Mantém só o necessário: a partir do keyframe mais recente que ainda cobre `durationSec`.
  private trim(): void {
    if (this.video.length === 0) return;
    const newest = this.video[this.video.length - 1].ptsUs;
    const cutoff = newest - this.settings.durationSec * 1e6;
    let startIdx = 0;
    for (let i = 1; i < this.video.length; i++) {
      if (this.video[i].ptsUs > cutoff) break;
      if (this.video[i].key) startIdx = i;
    }
    if (startIdx > 0) this.video.splice(0, startIdx);
    const videoStart = this.video[0].ptsUs;
    let a = 0;
    while (a < this.audio.length && this.audio[a].ptsUs < videoStart) a++;
    if (a > 0) this.audio.splice(0, a);
  }

  private async writeMp4(): Promise<string | null> {
    const newest = this.video[this.video.length - 1]?.ptsUs;
    if (newest === undefined) {
      this.notify("Clipe vazio", "Ainda não tem vídeo no buffer — espere alguns segundos.");
      return null;
    }
    // Keyframe mais recente que cobre a duração pedida.
    const cutoff = newest - this.settings.durationSec * 1e6;
    let startIdx = 0;
    for (let i = 0; i < this.video.length; i++) {
      if (this.video[i].ptsUs > cutoff) break;
      if (this.video[i].key) startIdx = i;
    }
    const video = this.video.slice(startIdx);
    const first = video[0];
    if (!first.key || !first.avcC) return null;
    const startUs = first.ptsUs;
    const endUs = newest + Math.round(1e6 / this.fps);
    const audio = this.audio.filter((s) => s.ptsUs >= startUs && s.ptsUs < endUs);
    const hasAudio = audio.length > 0;

    const dir = this.clipsDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
    const path = this.uniqueClipPath(`${this.sourceName()} - ${stamp}`);
    // Direto pro arquivo (sem montar o MP4 inteiro na memória): lê cada amostra do anel e o muxer
    // escreve em blocos de 4 MiB; o índice (moov) vai no fim. Síncrono de propósito — o anel não
    // pode girar por cima das amostras no meio da leitura.
    const fd = openSync(path, "w");
    try {
      const muxer = new Muxer({
        target: new StreamTarget({
          onData: (data, position) => void writeSync(fd, data, 0, data.length, position),
          chunked: true,
          chunkSize: 4 * 1024 * 1024,
        }),
        video: { codec: "avc", width: first.width ?? 1920, height: first.height ?? 1080 },
        audio: hasAudio ? { codec: "opus", numberOfChannels: 2, sampleRate: 48000 } : undefined,
        fastStart: false,
        firstTimestampBehavior: "cross-track-offset",
      });

      // Intercala por tempo (o muxer agrupa em chunks por faixa, mas espera ordem crescente geral).
      let ai = 0;
      const pushAudioUntil = (us: number) => {
        while (ai < audio.length && audio[ai].ptsUs <= us) {
          const s = audio[ai];
          muxer.addAudioChunkRaw(s.data, "key", s.ptsUs, OPUS_FRAME_US, ai === 0 ? { decoderConfig: { codec: "opus", numberOfChannels: 2, sampleRate: 48000, description: opusHead() } } : undefined);
          ai++;
        }
      };
      for (let i = 0; i < video.length; i++) {
        const s = video[i];
        const next = video[i + 1]?.ptsUs ?? endUs;
        pushAudioUntil(s.ptsUs);
        const meta = s.key && s.avcC
          ? { decoderConfig: { codec: s.codecString ?? "avc1.640033", codedWidth: s.width, codedHeight: s.height, description: s.avcC } }
          : undefined;
        muxer.addVideoChunkRaw(this.ring.read(s.span), s.key ? "key" : "delta", s.ptsUs, Math.max(1, next - s.ptsUs), meta);
      }
      pushAudioUntil(Number.MAX_SAFE_INTEGER);
      muxer.finalize();
    } catch (err) {
      closeSync(fd);
      await unlink(path).catch(() => {});
      throw err;
    }
    closeSync(fd);
    console.log(`[clip] salvo ${path} (${((endUs - startUs) / 1e6).toFixed(1)}s, ${video.length} frames, ${audio.length} pacotes de áudio).`);
    return path;
  }

  private notify(title: string, body: string, onClick?: () => void): void {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body, silent: true });
    if (onClick) n.on("click", onClick);
    n.show();
  }
}
