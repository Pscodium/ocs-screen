// Tipos do clipe compartilhados entre main, preload e renderer (sem imports de propósito).
export interface ClipSettings {
  enabled: boolean;
  // Accelerator do Electron (ex.: "CommandOrControl+Alt+C").
  shortcut: string;
  durationSec: 15 | 30 | 60;
  includeMic: boolean;
  // Áudio dos apps (sistema inteiro, Discord incluso).
  includeSystemAudio: boolean;
}

export const DEFAULT_CLIP_SETTINGS: ClipSettings = {
  enabled: false,
  shortcut: "Alt+Shift+C",
  durationSec: 30,
  includeMic: true,
  includeSystemAudio: true,
};

export interface ClipStatus {
  settings: ClipSettings;
  // Gravando no buffer agora (recurso ligado + transmissão nativa ativa + encoder de pé).
  recording: boolean;
  // Segundos já disponíveis no buffer.
  bufferedSec: number;
  // Atalho registrado com sucesso (false = outro app já usa).
  shortcutRegistered: boolean;
  audioSources: string[];
  lastError: string | null;
}


export interface ClipFile {
  name: string;
  path: string;
  sizeBytes: number;
  modifiedMs: number;
  // data: URL da miniatura do shell do Windows (null se não tiver).
  thumbnail: string | null;
}
