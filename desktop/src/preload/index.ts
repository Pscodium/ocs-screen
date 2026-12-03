import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { ClipFile, ClipSavedKind, ClipSettings, ClipStatus } from "./clipTypes";
export type { ClipFile, ClipSavedKind, ClipSettings, ClipStatus };

export type RoomSocialMessage =
  | { type: "social"; event: "presence"; viewers: string[]; anonymous: number }
  | { type: "social"; event: "reaction"; nick: string; emoji: string };

export interface CaptureSource {
  id: string;
  name: string;
  type: "screen" | "window";
  thumbnailDataUrl: string;
  appIconDataUrl: string | null;
  // Preenchido no renderer (SourcePicker), não aqui — índice do monitor equivalente pra captura
  // nativa via DXGI (ver services/nativeCapture.ts). DXGI Desktop Duplication só captura monitor
  // inteiro, nunca janela, por isso isso nunca é setado pra type: "window".
  nativeMonitorIndex?: number;
  // Preenchido no renderer (SourcePicker) pra fontes tipo "window" — HWND extraído do `id` do
  // desktopCapturer (formato "window:<hwnd>:<n>" no Windows). Backend WGC (ver
  // WindowCaptureCore.h/docs/NATIVE_CAPTURE.md §Backend Abstrato), diferente do DXGI/monitor.
  nativeWindowHandle?: number;
}

export interface UpdateAvailableInfo {
  // null: a Store tem pacote novo mas o release do GitHub ainda não diz qual.
  version: string | null;
  releaseNotes: string | null;
  // Store: atualiza de dentro do app (StoreContext) em vez de só abrir a Store.
  inApp?: boolean;
}

export interface UpdateDownloadProgress {
  percent: number;
}

export interface NativeMonitor {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NativeTransportStartArgs {
  roomId: string;
  backendUrl: string;
  // Segredo do host devolvido pelo POST /rooms (ausente em backend antigo).
  hostSecret?: string;
  // Exatamente um dos dois — monitor inteiro (DXGI) ou janela específica (WGC). Ver
  // docs/NATIVE_CAPTURE.md §Backend Abstrato / WindowCaptureCore.h.
  monitorIndex?: number;
  hwnd?: number;
  targetFps: number;
  bitrateBps: number;
  stunUrls: string[];
  showCursor: boolean;
  // Opcional (padrão "h264") — PEDIDO, não garantia (cascata de fallback interna pode degradar
  // pra H.264, e o viewer pode não conseguir decodificar HEVC/AV1 — ver `onEncoderInfo`).
  codec?: "h264" | "hevc" | "av1";
}

// App com sessão de áudio (ou já silenciado) — ver ipcMain "native-audio:list-apps".
export interface AudioAppEntry {
  // Nome do executável (ex.: "Discord.exe") — é por isso que a exclusão é feita.
  exe: string;
  // Tocando áudio neste instante.
  active: boolean;
  // Silenciado na transmissão (não entra no áudio que os espectadores ouvem).
  excluded: boolean;
}

export interface NativeCaptureStats {
  // Frames de fato entregues no último segundo — distinto do fps que o LiveKit reporta (esse é
  // do lado de captura, antes do encoder; útil pra diferenciar "captura tá lenta" de "encoder tá
  // gargalando" quando o fps geral cai).
  fps: number;
  // Tentativas de `AcquireNextFrame` que estouraram o timeout sem frame novo — normal em tela
  // parada, só vira sinal de problema se aparecer junto com fps baixo em tela em movimento.
  timeouts: number;
}

const api = {
  window: {
    minimize: () => ipcRenderer.send("window:minimize"),
    toggleMaximize: () => ipcRenderer.send("window:toggle-maximize"),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke("window:is-maximized"),
    close: () => ipcRenderer.send("window:close"),
    setWidgetMode: (isLive: boolean) => ipcRenderer.send("window:set-widget-mode", isLive),
    setPickerMode: (open: boolean) => ipcRenderer.send("window:set-picker-mode", open),
    setWidgetPreview: (on: boolean) => ipcRenderer.send("window:set-widget-preview", on),
  },
  viewer: {
    // Abre o viewer web da sala numa janela própria (aba "Assistir", ver main/index.ts "viewer:open").
    open: (url: string) => ipcRenderer.send("viewer:open", url),
  },
  tray: {
    setStatus: (isLive: boolean, viewerCount: number, viewerUrl: string | null) =>
      ipcRenderer.send("tray:set-status", isLive, viewerCount, viewerUrl),
    // "Encerrar transmissão" clicado no menu da bandeja.
    onStop: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on("tray:stop", listener);
      return () => {
        ipcRenderer.removeListener("tray:stop", listener);
      };
    },
  },
  system: {
    userName: (): Promise<string> => ipcRenderer.invoke("system:user-name"),
    // Nome do Discord desktop aberto (null se fechado) — sugestão de apelido, ver discordPresence.ts.
    discordUserName: (): Promise<string | null> => ipcRenderer.invoke("discord:user-name"),
  },
  clipboard: {
    writeText: (text: string): Promise<void> => ipcRenderer.invoke("clipboard:write-text", text),
  },
  capture: {
    // `windowsOnly` — atualização periódica do seletor (miniaturas ao vivo + janelas novas) sem
    // tocar nas telas: listar telas pausa a captura nativa de monitor por um instante (ver
    // "capture:list-sources"), o que a cada ~1s viraria buraco no vídeo de uma transmissão no ar.
    // `windowsOnly`/`screensOnly` relistam só um tipo (mais barato — `getSources` trava a thread main).
    listSources: (options?: { windowsOnly?: boolean; screensOnly?: boolean }): Promise<CaptureSource[]> =>
      ipcRenderer.invoke("capture:list-sources", options),
    // Miniaturas AO VIVO das janelas (desenhadas pelo DWM por cima do app): retângulo de cada
    // tile + área visível, em pixels físicos da área cliente. Lista vazia remove todas.
    setLiveThumbnails: (
      items: { hwnd: number; x: number; y: number; w: number; h: number }[],
      clip: { x: number; y: number; w: number; h: number },
    ) => ipcRenderer.send("capture:live-thumbnails", items, clip),
    topLevelWindows: (): Promise<number[]> => ipcRenderer.invoke("capture:top-level-windows"),
    displaySignature: (): Promise<string> => ipcRenderer.invoke("capture:display-signature"),
    // Miniatura RGBA da transmissão no ar (pipeline nativo) — null sem frame pronto/fora do nativo.
    preview: (): Promise<{ width: number; height: number; data: Uint8Array } | null> => ipcRenderer.invoke("capture:preview"),
  },
  updater: {
    onAvailable: (callback: (info: UpdateAvailableInfo) => void) => {
      const listener = (_event: IpcRendererEvent, info: UpdateAvailableInfo) => callback(info);
      ipcRenderer.on("update:available", listener);
      return () => ipcRenderer.removeListener("update:available", listener);
    },
    onDownloadProgress: (callback: (progress: UpdateDownloadProgress) => void) => {
      const listener = (_event: IpcRendererEvent, progress: UpdateDownloadProgress) => callback(progress);
      ipcRenderer.on("update:download-progress", listener);
      return () => ipcRenderer.removeListener("update:download-progress", listener);
    },
    onDownloaded: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on("update:downloaded", listener);
      return () => ipcRenderer.removeListener("update:downloaded", listener);
    },
    onError: (callback: (message: string) => void) => {
      const listener = (_event: IpcRendererEvent, message: string) => callback(message);
      ipcRenderer.on("update:error", listener);
      return () => ipcRenderer.removeListener("update:error", listener);
    },
    download: () => ipcRenderer.send("update:download"),
    install: () => ipcRenderer.send("update:install"),
    // "github" = instalador (baixa e instala aqui), "store" = Microsoft Store (abre a Store), "dev" = nada.
    channel: (): Promise<"github" | "store" | "dev"> => ipcRenderer.invoke("update:channel"),
    openStore: () => ipcRenderer.send("update:open-store"),
    // Checagem manual (botão da barra). "available" também dispara o `update:available` normal.
    check: (): Promise<"available" | "none" | "error" | "live"> => ipcRenderer.invoke("update:check"),
  },
  // Captura nativa (DXGI Desktop Duplication) — ver docs/NATIVE_CAPTURE.md. Frames não passam
  // pela ponte de IPC normal — só start/stop/listMonitors. O `MessagePort` em si NÃO atravessa o
  // contextBridge como argumento de callback (não é confiável fazer isso, mesmo sendo um dos
  // tipos "especiais"); em vez disso, `window.postMessage` mais abaixo entrega o port direto pro
  // mundo principal via `transfer`, que é o jeito documentado pelo Electron de fazer essa ponte.
  nativeCapture: {
    isAvailable: (): Promise<boolean> => ipcRenderer.invoke("native-capture:available"),
    listMonitors: (): Promise<NativeMonitor[]> => ipcRenderer.invoke("native-capture:list-monitors"),
    start: (monitorIndex: number, targetFps: number) => ipcRenderer.send("native-capture:start", monitorIndex, targetFps),
    stop: () => ipcRenderer.send("native-capture:stop"),
    setCursorEnabled: (enabled: boolean) => ipcRenderer.send("native-capture:set-cursor-enabled", enabled),
    onError: (callback: (message: string) => void) => {
      const listener = (_event: IpcRendererEvent, message: string) => callback(message);
      ipcRenderer.on("native-capture:error", listener);
      return () => ipcRenderer.removeListener("native-capture:error", listener);
    },
    onStats: (callback: (stats: NativeCaptureStats) => void) => {
      const listener = (_event: IpcRendererEvent, stats: NativeCaptureStats) => callback(stats);
      ipcRenderer.on("native-capture:stats", listener);
      return () => ipcRenderer.removeListener("native-capture:stats", listener);
    },
  },
  // Apps silenciados no áudio da transmissão nativa (mixer por app, ver AudioCaptureCore.h) —
  // `setExcluded` salva a preferência e aplica na hora se tiver transmissão no ar.
  // Clipe dos últimos N segundos (experimental) — ver main/clipRecorder.ts.
  clip: {
    getStatus: (): Promise<ClipStatus> => ipcRenderer.invoke("clip:get-status"),
    // Miniatura ao vivo do monitor que o clipe sem transmissão grava (seletor de telas).
    standbyPreview: (): Promise<{ monitorIndex: number; width: number; height: number; data: Uint8Array } | null> =>
      ipcRenderer.invoke("clip:standby-preview"),
    updateSettings: (patch: Partial<ClipSettings>): Promise<ClipStatus> => ipcRenderer.invoke("clip:update-settings", patch),
    save: (): Promise<string | null> => ipcRenderer.invoke("clip:save"),
    openFolder: (): Promise<void> => ipcRenderer.invoke("clip:open-folder"),
    list: (): Promise<ClipFile[]> => ipcRenderer.invoke("clip:list"),
    open: (path: string): Promise<void> => ipcRenderer.invoke("clip:open", path),
    show: (path: string): Promise<void> => ipcRenderer.invoke("clip:show", path),
    remove: (path: string): Promise<boolean> => ipcRenderer.invoke("clip:delete", path),
    // Editor: salva o corte como arquivo NOVO (nome livre, o main deixa seguro/único).
    saveEdited: (name: string, data: Uint8Array): Promise<string | null> => ipcRenderer.invoke("clip:save-edited", name, data),
    duplicate: (path: string, name: string): Promise<string | null> => ipcRenderer.invoke("clip:duplicate", path, name),
    rename: (path: string, name: string): Promise<string | null> => ipcRenderer.invoke("clip:rename", path, name),
    // kind: "capture" = clipe novo do atalho (toca o som, conta no widget); "edit" = corte/cópia
    // salvo pelo editor.
    onSaved: (callback: (path: string, kind: ClipSavedKind) => void) => {
      const listener = (_event: IpcRendererEvent, path: string, kind: ClipSavedKind) => callback(path, kind);
      ipcRenderer.on("clip:saved", listener);
      return () => {
        ipcRenderer.removeListener("clip:saved", listener);
      };
    },
    onStatus: (callback: (status: ClipStatus) => void) => {
      const listener = (_event: IpcRendererEvent, status: ClipStatus) => callback(status);
      ipcRenderer.on("clip:status", listener);
      return () => {
        ipcRenderer.removeListener("clip:status", listener);
      };
    },
  },
  nativeAudio: {
    listApps: (): Promise<AudioAppEntry[]> => ipcRenderer.invoke("native-audio:list-apps"),
    setExcluded: (excludedApps: string[]): Promise<boolean> => ipcRenderer.invoke("native-audio:set-excluded", excludedApps),
  },
  // Transporte nativo (libdatachannel, ver docs/NATIVE_CAPTURE.md Fase 4) — publish opt-in que
  // pula LiveKit pro vídeo. Ver ipcMain.handle("native-transport:*") em main/index.ts.
  nativeTransport: {
    isAvailable: (): Promise<boolean> => ipcRenderer.invoke("native-transport:available"),
    start: (args: NativeTransportStartArgs): Promise<boolean> => ipcRenderer.invoke("native-transport:start", args),
    stop: (): Promise<void> => ipcRenderer.invoke("native-transport:stop"),
    // Liga/desliga o cursor NA HORA, durante uma transmissão já ativa — antes não existia (o
    // toggle "Mostrar cursor" só valia no instante em que a transmissão começava). Pra janela
    // (WGC) precisa de `WindowCaptureCore::SetCaptureCursor` aplicando ao vivo (ver
    // WindowCaptureCore.cpp); pra monitor (DXGI) já era possível (`CaptureCore::SetCaptureCursor`
    // lido a cada frame), só faltava alguém chamar durante o live.
    setCursorEnabled: (enabled: boolean): Promise<void> => ipcRenderer.invoke("native-transport:set-cursor", enabled),
    // Troca de fonte ao vivo (monitor↔monitor, janela↔janela, monitor↔janela) — antes bloqueado
    // com aviso fixo no pipeline nativo. Ver ipcMain.handle("native-transport:swap-source").
    swapSource: (args: { monitorIndex?: number; hwnd?: number; showCursor: boolean }): Promise<boolean> =>
      ipcRenderer.invoke("native-transport:swap-source", args),
    // `viewerId` identifica de qual sessão é o evento (1 por espectador, ver
    // docs/NATIVE_CAPTURE.md Fase 4 "SFU"); `connectedCount` é quantos espectadores estão
    // conectados AGORA no total — usado pro contador no LiveCard.
    onState: (callback: (info: { viewerId: string; state: string; connectedCount: number }) => void) => {
      const listener = (_event: IpcRendererEvent, info: { viewerId: string; state: string; connectedCount: number }) =>
        callback(info);
      ipcRenderer.on("native-transport:state", listener);
      return () => ipcRenderer.removeListener("native-transport:state", listener);
    },
    // Host liga/desliga/limita ping, desenho e reações dos espectadores.
    setInteractions: (level: "off" | "low" | "normal"): Promise<void> => ipcRenderer.invoke("room:set-interactions", level),
    // Camada social: lista de quem assiste com apelido e reações (ver backend nativeWsRelay.ts).
    onSocial: (callback: (msg: RoomSocialMessage) => void) => {
      const listener = (_event: IpcRendererEvent, msg: RoomSocialMessage) => callback(msg);
      ipcRenderer.on("room:social", listener);
      return (): void => {
        ipcRenderer.removeListener("room:social", listener);
      };
    },
    onEnded: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on("native-transport:ended", listener);
      return () => ipcRenderer.removeListener("native-transport:ended", listener);
    },
    onError: (callback: (message: string) => void) => {
      const listener = (_event: IpcRendererEvent, message: string) => callback(message);
      ipcRenderer.on("native-transport:error", listener);
      return () => ipcRenderer.removeListener("native-transport:error", listener);
    },
    // Avisa se o encoder caiu pro fallback de software (Media Foundation) por NVENC indisponível
    // e/ou o codec ativo (pode ter degradado de HEVC pra H.264, ver docs/NATIVE_CAPTURE.md Fase 3
    // "Fallback de encoder por software"/"HEVC"). Dispara de novo se reiniciar em H.264 porque o
    // viewer não conseguiu decodificar HEVC.
    // Aviso de captura (hoje: tela cheia exclusiva, tarefa B2) — `null` = aviso resolvido.
    onCaptureWarning: (callback: (message: string | null) => void) => {
      const listener = (_event: IpcRendererEvent, message: string | null) => callback(message);
      ipcRenderer.on("native-transport:capture-warning", listener);
      return () => ipcRenderer.removeListener("native-transport:capture-warning", listener);
    },
    // Aviso "espectador conectado sem receber vídeo" (ver `viewer_no_data` no main) — `null` = resolvido.
    onViewerWarning: (callback: (message: string | null) => void) => {
      const listener = (_event: IpcRendererEvent, message: string | null) => callback(message);
      ipcRenderer.on("native-transport:viewer-warning", listener);
      return () => ipcRenderer.removeListener("native-transport:viewer-warning", listener);
    },
    onEncoderInfo: (callback: (info: { software: boolean; hardwareMft: boolean; nvencFailure: "none" | "no-driver" | "driver-too-old" | "other" | "disabled"; codec: "h264" | "hevc" | "av1" }) => void) => {
      const listener = (_event: IpcRendererEvent, info: { software: boolean; hardwareMft: boolean; nvencFailure: "none" | "no-driver" | "driver-too-old" | "other" | "disabled"; codec: "h264" | "hevc" | "av1" }) =>
        callback(info);
      ipcRenderer.on("native-transport:encoder", listener);
      return () => ipcRenderer.removeListener("native-transport:encoder", listener);
    },
  },
};

// Fora do objeto exposto por contextBridge de propósito — encaminha o MessagePort recebido do
// main process pro mundo principal (onde o React roda) via `window.postMessage` com transfer
// list. `window.postMessage` é uma API de DOM padrão, atravessa o isolamento de contexto do
// Electron de verdade (diferente de tentar devolver o port como argumento de uma função exposta
// pelo contextBridge, que não entrega o port utilizável do outro lado).
ipcRenderer.on("native-capture:port", (event) => {
  window.postMessage("native-capture:port", "*", event.ports);
});

export type ScreenShareApi = typeof api;

contextBridge.exposeInMainWorld("screenshare", api);
