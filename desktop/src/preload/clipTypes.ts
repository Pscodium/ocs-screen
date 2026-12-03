// Tipos do clipe compartilhados entre main, preload e renderer (sem imports de propósito).

// Qualidade do vídeo do clipe:
// - "standard": mesmo bitrate da transmissão (teto 20 Mbps), encoder em modo baixa latência — o
//   comportamento original;
// - "high"/"max": encoder em modo gravação (VBR, tuning HIGH_QUALITY, AQ — ver
//   EncoderCore::SetArchivalMode) com bitrate pela resolução/FPS da captura (bits por pixel).
export type ClipQuality = "standard" | "high" | "max";

export interface ClipQualityProfile {
  label: string;
  // Modo gravação no NVENC (false = mesmo modo da transmissão).
  archival: boolean;
  // Bits por pixel por frame — bitrate = largura × altura × fps × bpp (null = bitrate da transmissão).
  bitsPerPixel: number | null;
}

// Perfis centralizados (CLAUDE.md §Bitrate) — referência 1080p60: Alta ≈ 15 Mbps, Máxima ≈ 25 Mbps.
export const CLIP_QUALITY_PROFILES: Record<ClipQuality, ClipQualityProfile> = {
  standard: { label: "Padrão (igual à transmissão)", archival: false, bitsPerPixel: null },
  high: { label: "Alta", archival: true, bitsPerPixel: 0.12 },
  max: { label: "Máxima", archival: true, bitsPerPixel: 0.2 },
};

// Limites do bitrate do clipe (arquivo local — não depende da rede, só de memória/disco).
export const CLIP_MIN_BITRATE_BPS = 6_000_000;
export const CLIP_MAX_BITRATE_BPS = 80_000_000;
// Teto do modo "standard" (comportamento original).
export const CLIP_STANDARD_MAX_BITRATE_BPS = 20_000_000;

export function clipBitrateBps(quality: ClipQuality, width: number, height: number, fps: number, streamBitrateBps: number): number {
  const bpp = CLIP_QUALITY_PROFILES[quality].bitsPerPixel;
  if (bpp === null || width <= 0 || height <= 0) return Math.min(streamBitrateBps, CLIP_STANDARD_MAX_BITRATE_BPS);
  return Math.round(Math.min(CLIP_MAX_BITRATE_BPS, Math.max(CLIP_MIN_BITRATE_BPS, width * height * fps * bpp)));
}

export interface ClipSettings {
  enabled: boolean;
  // Accelerator do Electron (ex.: "CommandOrControl+Alt+C").
  shortcut: string;
  durationSec: 15 | 30 | 60;
  includeMic: boolean;
  // Supressão de ruído no microfone (RNNoise, no addon nativo).
  micNoiseSuppression: boolean;
  // Áudio dos apps (sistema inteiro, Discord incluso).
  includeSystemAudio: boolean;
  quality: ClipQuality;
  // Grava o buffer com o app aberto, mesmo sem transmissão (captura o monitor principal). Pesa na
  // GPU (captura + NVENC o tempo todo) — desligado por padrão.
  recordWithoutStream: boolean;
}

export const DEFAULT_CLIP_SETTINGS: ClipSettings = {
  enabled: false,
  shortcut: "Alt+Shift+C",
  durationSec: 30,
  includeMic: true,
  micNoiseSuppression: true,
  includeSystemAudio: true,
  quality: "high",
  recordWithoutStream: false,
};

export interface ClipStatus {
  settings: ClipSettings;
  // Gravando no buffer agora (recurso ligado + transmissão nativa ativa + encoder de pé).
  recording: boolean;
  // Segundos já disponíveis no buffer.
  bufferedSec: number;
  // Bitrate do vídeo do clipe em uso (0 = não gravando).
  videoBitrateBps: number;
  // Atalho registrado com sucesso (false = outro app já usa).
  shortcutRegistered: boolean;
  audioSources: string[];
  lastError: string | null;
  // Preview ao vivo do Chromium nas OUTRAS telas pode rodar junto do clipe sem transmissão — só com
  // a captura de tela via WGC do Chromium, ligada no início do app (ver main/index.ts).
  otherScreenPreviews: boolean;
}

// Origem do evento "clip:saved": atalho durante a transmissão ou editor (corte/duplicar).
export type ClipSavedKind = "capture" | "edit";

export interface ClipFile {
  name: string;
  path: string;
  sizeBytes: number;
  modifiedMs: number;
  // data: URL da miniatura do shell do Windows (null se não tiver).
  thumbnail: string | null;
}

// Esquema próprio que serve os arquivos da pasta de clipes pro <video> do editor (com Range — ver
// ClipRecorder.serveClip). Só o NOME do arquivo vai na URL; o main resolve dentro da pasta.
export const CLIP_PROTOCOL = "ocs-clip";

export function clipUrl(name: string): string {
  return `${CLIP_PROTOCOL}://clips/${encodeURIComponent(name)}`;
}
