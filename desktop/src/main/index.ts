import {
  app,
  shell,
  screen,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  desktopCapturer,
  clipboard,
  nativeImage,
  MessageChannelMain,
  protocol,
  type MessagePortMain,
} from "electron";
import { join } from "path";
import { userInfo } from "os";
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from "fs";
import { autoUpdater } from "electron-updater";
import WebSocket from "ws";
import { IceTelemetry, iceServerKinds } from "./iceTelemetry";
import { ClipRecorder, loadClipSettings, type ClipAddon, type ClipSettings } from "./clipRecorder";
import { ClipStandby, type StandbyAddon } from "./clipStandby";
import { startTransportWorker, type TransportWorkerMsg } from "./transportWorker";
import { CLIP_PROTOCOL } from "../preload/clipTypes";
import { destroyPingOverlay, setPingOverlayCaptureExcluder, showPingEffect } from "./pingOverlay";
import { destroyDiscordPresence, getDiscordUserName, setDiscordStreaming } from "./discordPresence";
import { isCrashUploadEnabled, reportJsCrash, setCrashUploadEnabled, startCrashReporter } from "./crashReports";

// Crash nativo (Crashpad) salvo localmente e, com consentimento, enviado ao backend — ver
// crashReports.ts. Sem o crashReporter, o Chromium nem salva o dump.
startCrashReporter();

// Crashpad acima só pega crash NATIVO (SEH/access violation). Exceção JS não tratada no processo
// main é fatal por padrão no Node (stack impresso no stderr, processo morre) — sem dump, sem
// evento no Windows Event Viewer, e o stderr pode nem chegar no terminal dependendo de como o
// Electron reencaminha stdio dos processos filhos. Gravar em arquivo garante que o erro fica
// visível na próxima reprodução, independente do console.
process.on("uncaughtException", (err) => {
  try {
    const logPath = join(app.getPath("userData"), "uncaught-exception.log");
    const entry = `[${new Date().toISOString()}] ${err.stack ?? err}\n`;
    // Bug real corrigido: `createWriteStream(...).end(entry)` só AGENDA a escrita (assíncrona) —
    // `app.exit(1)` logo abaixo é IMEDIATO e quase sempre vencia a corrida, matando o processo
    // ANTES do arquivo ser gravado de verdade (o log ficava vazio/inexistente mesmo quando essa
    // exceção era exatamente a causa do fechamento — mascarou a investigação de um crash real
    // nesta sessão). `writeFileSync` bloqueia até terminar, garantindo que o log existe antes do
    // `app.exit()`.
    writeFileSync(logPath, entry, { flag: "a" });
  } catch {
    // se nem isso funcionar, não tem mais nada a fazer — deixa cair mesmo
  }
  console.error("[uncaughtException]", err);
  void reportJsCrash(String(err.stack ?? err)).finally(() => app.exit(1));
});

// Mesmo raciocínio do handler acima, pra rejeição de Promise não tratada (Electron mata o
// processo por padrão nesse caso também, mesma classe de "fecha sem rastro" — só que
// `uncaughtException` sozinho não pega isso).
process.on("unhandledRejection", (reason) => {
  try {
    const logPath = join(app.getPath("userData"), "uncaught-exception.log");
    const entry = `[${new Date().toISOString()}] [unhandledRejection] ${reason instanceof Error ? reason.stack : reason}\n`;
    writeFileSync(logPath, entry, { flag: "a" });
  } catch {
    // idem
  }
  console.error("[unhandledRejection]", reason);
  void reportJsCrash(`[unhandledRejection] ${reason instanceof Error ? reason.stack : String(reason)}`).finally(() => app.exit(1));
});

// `backgroundThrottling: false` (webPreferences) só evita o Chromium throttlar TIMERS/rAF do
// renderer quando a janela fica oclusa/sem foco — existe uma camada SEPARADA, em nível de
// processo, que baixa a prioridade de agendamento do processo renderer inteiro (não só JS) nesse
// mesmo cenário, e essa aqui só se desliga por flag de linha de comando (tem que rodar ANTES de
// app.whenReady()). Browsers de verdade (Chrome/Edge) já rodam com esse comportamento mais afinado
// pra WebRTC/captura de tela; Electron herda o padrão agressivo do Chromium. Isso explica o app
// desktop continuar perdendo pro navegador mesmo depois do fix de `backgroundThrottling` — o
// processo inteiro (não só os timers) tava sendo despriorizado pelo Windows quando um jogo em
// tela cheia cobre o widget.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

// O Chromium mantém uma lista interna de GPU/driver marcados como "problemáticos" — quando a
// combinação bate nessa lista, ele cai pra renderização/composição por SOFTWARE silenciosamente,
// sem nenhum aviso na UI (diferente do toggle visível de "aceleração de hardware" que o Chrome/
// Edge de verdade expõem em Configurações). Electron herda essa mesma lista. Como a captura de
// tela (WGC) passa pelo processo de GPU do Chromium antes de chegar no encoder, isso explicaria
// o app desktop entregar FPS pior que o navegador mesmo com o ENCODER confirmado em hardware
// (MediaFoundationVideoEncodeAccelerator) — o gargalo seria a composição/cópia do frame capturado,
// não o encode em si. `ignore-gpu-blocklist` força o Chromium a tentar hardware mesmo se achar
// que o driver é problemático; `enable-gpu-rasterization` força rasterização por GPU em vez de
// software; `disable-gpu-sandbox` é workaround documentado pra travas de captura de tela via GPU
// no Windows quando o processo de GPU roda sandboxado.
app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("disable-gpu-sandbox");
// Clipe sem transmissão: o capturer de tela padrão do Chromium (DXGI) duplica TODOS os monitores da
// placa, então o preview ao vivo de qualquer tela no seletor impedia o clipe de capturar (medido:
// "captura do monitor não iniciou" em loop). Com o capturer WGC do Chromium os dois convivem. Só
// liga pra quem deixou o recurso ligado (a chave vale pro processo inteiro, decidida no início):
// ligar no meio da sessão vale a partir da próxima abertura — até lá o seletor usa miniatura
// estática nas outras telas.
const CLIP_STANDBY_AT_LAUNCH = (() => {
  const s = loadClipSettings();
  return s.enabled && s.recordWithoutStream;
})();
if (CLIP_STANDBY_AT_LAUNCH) app.commandLine.appendSwitch("enable-features", "AllowWgcScreenCapturer");

// `ocs-clip://` — arquivos da pasta de clipes pro editor (ver ClipRecorder.serveClip). Registro de
// privilégios tem que acontecer antes do `ready`; `stream` habilita Range/seek no <video>.
protocol.registerSchemesAsPrivileged([
  { scheme: CLIP_PROTOCOL, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
]);

// `assets/icon.png` (empacotado via `files` no electron-builder.yml). Antes apontava pra
// `build/icon.png`, que não existe — bandeja e janela ficavam sem logo.
const ICON_PATH = join(__dirname, "../../assets/icon.png");

// O app abre direto na tela de transmissão (configurações + grade de telas/janelas, ver HomePage) —
// sem tela inicial pequena antes. Mínimo garante sidebar (300px) + 2 colunas de miniaturas.
const NORMAL_SIZE = { width: 1000, height: 700 };
const NORMAL_MIN_SIZE = { width: 800, height: 540 };
// Widget ao vivo: status/tempo/ações, sala, link e uma faixa de estatísticas. Em dev cresce pra caber
// o painel de diagnóstico (só existe em `import.meta.env.DEV` no renderer). Com o preview ligado,
// ganha a altura da miniatura 16:9 (largura útil 352px → 198px + espaçamento).
const WIDGET_BASE = { width: 380, height: app.isPackaged ? 262 : 330 };
const WIDGET_PREVIEW_EXTRA = 208;
let widgetPreview = false;
function widgetSize(): { width: number; height: number } {
  return { width: WIDGET_BASE.width, height: WIDGET_BASE.height + (widgetPreview ? WIDGET_PREVIEW_EXTRA : 0) };
}
const WIDGET_MARGIN = 24;
// Seletor aberto a partir do widget (troca de fonte ao vivo) — mesmo tamanho da tela normal.
const PICKER_SIZE = NORMAL_SIZE;

// `mainWindow` continua existindo só pra coisas que são inerentemente singulares (tray
// mostrar/focar, mensagens de update) — a primeira janela criada. Comandos que agem "na janela
// que mandou o comando" (minimizar, widget, picker, watch) resolvem a janela via
// `BrowserWindow.fromWebContents(event.sender)`, não mais nesse global — é o que permite abrir
// uma segunda janela de teste (ver `resolveWindow` e window:open-test-window) sem que os
// controles de uma janela mexam na outra por engano.
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
// O seletor de fonte fecha (e tenta restaurar o tamanho normal) assim que o usuário escolhe uma
// fonte — mas a captura/publish ainda leva um tempo pra terminar depois disso. Se a transmissão
// já tiver ficado ao vivo nesse meio tempo, o fechamento do seletor não pode desfazer o widget.
// Continua global (não por-janela) — não esperado que duas janelas transmitam ao mesmo tempo;
// suficiente pro caso de uso real (uma janela hosteia, outra só assiste pra teste).
let isWidgetMode = false;

function resolveWindow(event: { sender: Electron.WebContents }): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender);
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: NORMAL_SIZE.width,
    height: NORMAL_SIZE.height,
    minWidth: NORMAL_MIN_SIZE.width,
    minHeight: NORMAL_MIN_SIZE.height,
    frame: false,
    show: false,
    backgroundColor: "#0e0f13",
    icon: ICON_PATH,
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      sandbox: false,
      // Necessário pra capturar tela sem prompt do navegador — o desktopCapturer resolve o
      // stream via chromeMediaSourceId, que só funciona com Electron não-sandboxed.
      //
      // backgroundThrottling: por padrão o Chromium reduz a prioridade de timers/pipeline de
      // mídia de uma janela que fica OCLUSA (coberta por outra janela) — mesmo com
      // setAlwaysOnTop, um jogo em tela cheia (principalmente fullscreen exclusivo) cobre o
      // widget, e o Chromium trata isso como "não visível". Testado em produção: FPS entregue
      // oscilava 20-55fps especificamente hosteando pelo app desktop (nunca pelo navegador numa
      // aba normal, que não sofre esse throttling porque uma aba de captura não fica "oclusa" da
      // mesma forma) — essa é a causa mais provável. Desligado porque esse app SEMPRE precisa
      // continuar codificando/transmitindo em velocidade plena, mesmo minimizado ou coberto.
      backgroundThrottling: false,
    },
  });

  window.on("ready-to-show", () => window.show());

  // F12 abre o DevTools — não tem menu padrão nessa janela frameless pra chegar nisso de outro jeito.
  window.webContents.on("before-input-event", (_event, input) => {
    if (input.type === "keyDown" && input.key === "F12") {
      window.webContents.toggleDevTools();
    }
  });

  // Só a última janela fechada derruba o processo (window-all-closed já cuida disso) — fechar
  // uma janela de teste secundária não pode matar o app inteiro com a principal ainda aberta.
  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
      // Janelas de "Assistir" não seguram o app aberto depois da principal fechar.
      for (const viewer of viewerWindows) viewer.close();
    }
  });

  window.webContents.setWindowOpenHandler((details) => {
    openExternalSafe(details.url);
    return { action: "deny" };
  });

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    window.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    window.loadFile(join(__dirname, "../renderer/index.html"));
  }

  if (!mainWindow) mainWindow = window;
  return window;
}

// Estado que o renderer manda (ver "tray:set-status") — o menu é remontado a cada mudança.
let trayLive = false;
let trayViewers = 0;
let trayViewerUrl: string | null = null;
// Balão "o app continua na bandeja" aparece uma vez por sessão — toda vez seria irritante.
let trayHintShown = false;

function showMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function viewersLabel(count: number): string {
  return `${count} espectador${count === 1 ? "" : "es"}`;
}

function rebuildTrayMenu(): void {
  if (!tray) return;
  tray.setToolTip(trayLive ? `OCS Screen — ao vivo (${viewersLabel(trayViewers)})` : "OCS Screen");

  const template: Electron.MenuItemConstructorOptions[] = [
    { label: `OCS Screen v${app.getVersion()}`, enabled: false },
    { type: "separator" },
  ];
  if (trayLive) {
    template.push(
      { label: `● Ao vivo — ${viewersLabel(trayViewers)}`, enabled: false },
      {
        label: "Copiar link da transmissão",
        enabled: !!trayViewerUrl,
        click: () => {
          if (trayViewerUrl) clipboard.writeText(trayViewerUrl);
        },
      },
      { label: "Mostrar card da transmissão", click: showMainWindow },
      { label: "Encerrar transmissão", click: () => mainWindow?.webContents.send("tray:stop") },
    );
  } else {
    template.push({ label: "Abrir OCS Screen", click: showMainWindow });
  }

  // Dev-only: `chrome://gpu` mostra "Hardware accelerated" vs "Software only" por recurso — o
  // jeito mais direto de confirmar se o Chromium caiu pra composição por software (ver flags
  // ignore-gpu-blocklist acima) sem depender de inferir isso pelo Gerenciador de Tarefas.
  if (!app.isPackaged) {
    template.push({
      label: "GPU Info (debug)",
      click: () => {
        const gpuWindow = new BrowserWindow({ width: 900, height: 700, title: "chrome://gpu" });
        gpuWindow.loadURL("chrome://gpu");
      },
    });
  }

  template.push(
    { type: "separator" },
    {
      label: "Enviar relatórios de erro",
      type: "checkbox",
      checked: isCrashUploadEnabled(),
      click: (item) => setCrashUploadEnabled(item.checked),
    },
    { type: "separator" },
    { label: "Sair", click: () => app.quit() },
  );
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function createTray(): void {
  const icon = nativeImage.createFromPath(ICON_PATH).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.on("click", showMainWindow);
  rebuildTrayMenu();

  // Minimizar o card de transmissão (widget) manda pra bandeja em vez da barra de tarefas — a
  // transmissão continua rodando. Fora do modo widget, minimizar continua normal.
  mainWindow?.on("minimize", () => {
    if (!isWidgetMode || !mainWindow) return;
    mainWindow.hide();
    if (!trayHintShown && tray) {
      trayHintShown = true;
      tray.displayBalloon({
        icon: nativeImage.createFromPath(ICON_PATH).resize({ width: 32, height: 32 }),
        title: "OCS Screen continua transmitindo",
        content: "O app está na bandeja. Clique no ícone pra voltar ao card da transmissão.",
      });
    }
  });
}

// Só http(s) sai pro navegador — `file:`, `ms-*:` e outros esquemas abririam um programa do sistema a
// partir de um link vindo de conteúdo remoto (viewer, notas de versão).
function openExternalSafe(rawUrl: string): void {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === "https:" || url.protocol === "http:") void shell.openExternal(url.href);
  } catch {
    // URL inválida — ignora
  }
}

// Canal de atualização: instalador do GitHub (electron-updater baixa e instala), Microsoft Store
// (só avisa; quem instala é a Store) ou dev (nada).
type UpdateChannel = "github" | "store" | "dev";
// Ganchos de teste, só em dev (ignorados no app empacotado):
// - OCS_TEST_UPDATE_FEED=<url>: canal GitHub lendo `latest.yml` de um feed genérico local.
// - OCS_TEST_STORE_UPDATE=1|0: canal Store com a resposta da Store simulada (1 = tem update).
const testUpdateFeed = !app.isPackaged ? process.env.OCS_TEST_UPDATE_FEED : undefined;
const testStoreUpdate = !app.isPackaged ? process.env.OCS_TEST_STORE_UPDATE : undefined;
const updateChannel: UpdateChannel = testUpdateFeed
  ? "github"
  : testStoreUpdate !== undefined
    ? "store"
    : !app.isPackaged
      ? "dev"
      : process.windowsStore
        ? "store"
        : "github";
const GITHUB_REPO = "Pscodium/ocs-screen";

function isNewerVersion(candidate: string, current: string): boolean {
  const parse = (v: string) => v.replace(/^v/, "").split(/[-+]/)[0].split(".").map((p) => Number.parseInt(p, 10) || 0);
  const a = parse(candidate);
  const b = parse(current);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

// Store: electron-updater fica desligado (política da Store proíbe self-update), mas dá pra avisar
// lendo o último release do GitHub — mesmo changelog do instalador, já em HTML (`body_html`). A
// versão pode levar alguns dias pra aparecer na Store (certificação); o modal avisa isso.
async function latestGithubRelease(): Promise<{ version: string; notes: string | null } | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: { Accept: "application/vnd.github.html+json", "User-Agent": "ScreenShare-app" },
    });
    if (!res.ok) return null;
    const release = (await res.json()) as { tag_name?: string; body_html?: string };
    if (!release.tag_name) return null;
    return { version: release.tag_name.replace(/^v/, ""), notes: typeof release.body_html === "string" ? release.body_html : null };
  } catch {
    return null; // sem internet / GitHub fora — silencioso, igual ao canal GitHub
  }
}

function mainHwnd(): number {
  const buf = mainWindow?.getNativeWindowHandle();
  return buf && buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : 0;
}

// Store: pergunta à própria Store (StoreContext, ver native/capture-core/src/StoreUpdate.cpp) se
// tem pacote novo — é o que ela vai instalar de fato. Changelog vem do GitHub (mesmo release).
// Sem addon (ou Store recusou): cai pro aviso antigo, baseado só no GitHub.
let storeInApp = false;
async function checkStoreUpdate(): Promise<boolean> {
  const gh = await latestGithubRelease();
  const ghNewer = gh !== null && isNewerVersion(gh.version, app.getVersion());
  let storeCount: number | null = null;
  try {
    if (testStoreUpdate !== undefined) storeCount = testStoreUpdate === "1" ? 1 : 0;
    else storeCount = nativeCapture ? (await nativeCapture.storeCheckUpdates(mainHwnd())).count : null;
    storeInApp = storeCount !== null;
  } catch (err) {
    console.warn("[update] StoreContext falhou:", err);
    storeInApp = false;
  }
  if (storeInApp ? storeCount === 0 : !ghNewer) return false;
  mainWindow?.webContents.send("update:available", {
    version: ghNewer ? gh.version : null,
    releaseNotes: ghNewer ? gh.notes : null,
    inApp: storeInApp,
  });
  return true;
}

function openStoreUpdates(): void {
  void shell.openExternal("ms-windows-store://downloadsandupdates");
}

async function installStoreUpdate(): Promise<void> {
  if (testStoreUpdate !== undefined) {
    mainWindow?.webContents.send("update:download-progress", { percent: 50 });
    return; // teste: não instala nada de verdade
  }
  if (!nativeCapture || !storeInApp) {
    openStoreUpdates();
    return;
  }
  try {
    mainWindow?.webContents.send("update:download-progress", { percent: 0 });
    const state = await nativeCapture.storeInstallUpdates(mainHwnd(), (p) => {
      mainWindow?.webContents.send("update:download-progress", { percent: Math.round(Math.min(1, p) * 100) });
    });
    // Normalmente o Windows fecha o app antes de chegar aqui (e reabre — RegisterApplicationRestart).
    if (state === "completed") mainWindow?.webContents.send("update:downloaded");
    else if (state === "canceled") mainWindow?.webContents.send("update:error", "Atualização cancelada.");
    else if (state === "no_updates") openStoreUpdates();
    else mainWindow?.webContents.send("update:error", `A Microsoft Store não conseguiu atualizar (${state}).`);
  } catch (err) {
    console.warn("[update] instalação pela Store falhou:", err);
    mainWindow?.webContents.send("update:error", "Não deu pra atualizar por aqui — abrindo a Microsoft Store.");
    openStoreUpdates();
  }
}

ipcMain.handle("update:channel", () => updateChannel);
ipcMain.on("update:open-store", openStoreUpdates);

// Baixa só quando o usuário aprovar no modal (não é auto-download nem auto-instala no quit) —
// pede pra "avisar e deixar o usuário escolher", não empurrar a atualização sem avisar.
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;
if (testUpdateFeed) {
  autoUpdater.forceDevUpdateConfig = true;
  autoUpdater.setFeedURL({ provider: "generic", url: testUpdateFeed });
}

function setupAutoUpdater(): void {
  autoUpdater.on("update-available", (info) => {
    mainWindow?.webContents.send("update:available", {
      version: info.version,
      // GitHub provider preenche isso com o corpo (markdown) do release — é o changelog.
      releaseNotes: typeof info.releaseNotes === "string" ? info.releaseNotes : null,
    });
  });

  autoUpdater.on("download-progress", (progress) => {
    mainWindow?.webContents.send("update:download-progress", { percent: Math.round(progress.percent) });
  });

  autoUpdater.on("update-downloaded", () => {
    mainWindow?.webContents.send("update:downloaded");
  });

  autoUpdater.on("error", (err) => {
    mainWindow?.webContents.send("update:error", err.message);
  });

  // process.windowsStore: instalado via MSIX da Microsoft Store — quem atualiza é a Store (e a
  // política proíbe self-update), então o electron-updater/GitHub fica desligado nesse caso.
  // app.isPackaged: em dev não existe app-update.yml (só gerado no build), checkForUpdates()
  // sempre falha nesse caso — nem tenta.
  if (updateChannel === "store") {
    // Espera a janela carregar pra o renderer já estar ouvindo `update:available`.
    mainWindow?.webContents.once("did-finish-load", () => void checkStoreUpdate());
  }
  const checkGithub = () =>
    autoUpdater.checkForUpdates().catch(() => {
      // Falha silenciosa de propósito (sem internet, GitHub fora do ar, etc.) — não é motivo
      // pra incomodar o usuário toda vez que abre o app.
    });
  if (updateChannel === "github") void checkGithub();
  // App fica dias aberto na bandeja — sem isso só via versão nova ao reabrir (o Monkado faz o
  // mesmo: checa de hora em hora). Não checa no meio de transmissão pra não interromper.
  if (updateChannel !== "dev") {
    setInterval(() => {
      if (ntActive) return;
      if (updateChannel === "store") void checkStoreUpdate();
      else void checkGithub();
    }, UPDATE_CHECK_INTERVAL_MS);
  }
}
const UPDATE_CHECK_INTERVAL_MS = 60 * 60_000;

// Checagem manual (botão da barra superior). Se tiver versão nova, o `update:available` normal
// também é enviado (abre o modal); o retorno só serve pro botão dizer "já está na mais recente".
type ManualCheckResult = "available" | "none" | "error" | "live";
ipcMain.handle("update:check", async (): Promise<ManualCheckResult> => {
  if (ntActive) return "live"; // nunca checa/atualiza no meio de transmissão
  if (updateChannel === "dev") return "none";
  try {
    if (updateChannel === "store") return (await checkStoreUpdate()) ? "available" : "none";
    const result = await autoUpdater.checkForUpdates();
    const version = result?.updateInfo.version;
    return version && isNewerVersion(version, app.getVersion()) ? "available" : "none";
  } catch (err) {
    console.warn("[update] checagem manual falhou:", err);
    return "error";
  }
});

ipcMain.on("update:download", () => {
  if (updateChannel === "store") {
    void installStoreUpdate();
    return;
  }
  if (updateChannel !== "github") return;
  // Atualização obrigatória pode ser pedida antes da checagem inicial terminar (ou depois dela ter
  // falhado) — checa de novo antes de baixar.
  autoUpdater
    .checkForUpdates()
    .then(() => autoUpdater.downloadUpdate())
    .catch((err) => {
      mainWindow?.webContents.send("update:error", err instanceof Error ? err.message : String(err));
    });
});

ipcMain.on("update:install", () => {
  if (updateChannel === "store") {
    // Pacote novo já instalado e o Windows não fechou o app: reabrir aplica.
    app.relaunch();
    app.quit();
    return;
  }
  autoUpdater.quitAndInstall();
});

app.whenReady().then(() => {
  // Clipe sem transmissão (se o usuário ligou) — começa com o app aberto.
  clipStandby.schedule(3000);
  protocol.handle(CLIP_PROTOCOL, (request) => clipRecorder.serveClip(request));
  createWindow();
  createTray();
  setupAutoUpdater();

  // Dev-only: `npm run dev:multi` seta essa env var pra abrir uma segunda janela junto, pra
  // testar host+espectador no mesmo PC sem precisar de dois computadores (ver scripts/dev-multi.js).
  if (!app.isPackaged && process.env.OPEN_TEST_WINDOW === "1") {
    createWindow();
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  app.quit();
});

// Transmissão nativa não tem NENHUMA rede de segurança do lado do backend (diferente do LiveKit,
// que detecta o host sumindo via webhook + TTL de sala vazia) — sem isso aqui, fechar o app com
// uma transmissão ativa deixava a sala presa pra sempre (bug real: continuava em "Assistir" depois
// do processo já ter morrido). `before-quit` intercepta uma vez (preventDefault), avisa o backend
// (best-effort, com timeout curto pra não travar o app fechando se o backend estiver fora do ar) e
// deixa o quit seguir de verdade na segunda vez.
let quitCleanupDone = false;
// Clipe sem transmissão: a worker de captura precisa sair da chamada nativa antes do processo
// encerrar (senão o addon é desmontado com ela usando o device — crash ao fechar).
let clipStandbyQuitDone = false;
app.on("before-quit", (event) => {
  if (clipStandbyQuitDone || !clipStandby.isActive) return;
  clipStandbyQuitDone = true;
  event.preventDefault();
  void clipStandby.stop().finally(() => app.quit());
});

// Transmissão sem sala (ou já limpa): ainda assim a worker do loop precisa sair antes do processo.
let transportQuitDone = false;
app.on("before-quit", (event) => {
  if (transportQuitDone || (!ntWorker && !ntWorkerExit)) return;
  if (ntActive && ntRoomId && ntBackendUrl && !quitCleanupDone) return; // o handler abaixo cuida
  transportQuitDone = true;
  event.preventDefault();
  stopNativeTransport();
  void (ntWorkerExit ?? Promise.resolve()).finally(() => app.quit());
});

app.on("before-quit", (event) => {
  destroyDiscordPresence();
  if (quitCleanupDone || !ntActive || !ntRoomId || !ntBackendUrl) return;
  quitCleanupDone = true;
  event.preventDefault();
  const roomId = ntRoomId;
  const backendUrl = ntBackendUrl;
  (async () => {
    try {
      const abort = new AbortController();
      const timeout = setTimeout(() => abort.abort(), 2000);
      await Promise.all([
        fetch(`${backendUrl}/rooms/${roomId}`, {
          method: "DELETE",
          headers: ntHostSecret ? { "X-Host-Secret": ntHostSecret } : {},
          signal: abort.signal,
        }).catch(() => {}),
        sendNativeTelemetry("end"),
      ]);
      clearTimeout(timeout);
    } finally {
      stopNativeTransport();
      await (ntWorkerExit ?? Promise.resolve());
      app.quit();
    }
  })();
});

// Window controls (a janela é frameless — precisa desses comandos vindos do titlebar custom).
// Resolvem a janela que MANDOU o comando (event.sender), não um global — permite ter mais de uma
// janela aberta (ver window:open-test-window) sem uma controlar a outra por engano.
ipcMain.on("window:minimize", (event) => resolveWindow(event)?.minimize());
ipcMain.on("window:toggle-maximize", (event) => {
  const win = resolveWindow(event);
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.handle("window:is-maximized", (event) => resolveWindow(event)?.isMaximized() ?? false);
ipcMain.on("window:close", (event) => resolveWindow(event)?.close());

// Aplica o tamanho/posição/travas do widget — usado tanto ao entrar ao vivo quanto ao voltar de
// um seletor de fonte aberto durante uma troca de fonte ao vivo (mesma forma dos dois casos).
function applyWidgetBounds(mainWindow: BrowserWindow): void {
  // ORDEM IMPORTA no Windows: setSize() enquanto resizable já é false é ignorado silenciosamente
  // em várias versões do Electron/Chromium (setResizable(false) muda o estilo nativo da janela —
  // WS_THICKFRAME — de um jeito que o SetWindowPos do resize seguinte não aplica). Redimensiona
  // PRIMEIRO, só trava resizable DEPOIS — bug real, já apanhado uma vez (não inverter de novo).
  // Pega o monitor onde a janela JÁ está (não sempre o primário) — se o usuário deixou o app no
  // monitor 2, o widget deve aparecer lá também, não "puxar" de volta pro monitor 1.
  const display = screen.getDisplayMatching(mainWindow.getBounds());
  const size = widgetSize();
  mainWindow.setSize(size.width, size.height);
  mainWindow.setResizable(false);
  // Nível "floating" (padrão de setAlwaysOnTop(true)) ainda fica atrás de outros always-on-top
  // (jogos fullscreen, outros overlays) — "screen-saver" é o nível mais alto que o Electron expõe,
  // fica acima de quase tudo. Também precisa aparecer em todos os workspaces/desktops virtuais e
  // por cima de apps fullscreen (senão some assim que o usuário troca de desktop virtual ou o jogo
  // vai fullscreen exclusivo).
  mainWindow.setAlwaysOnTop(true, "screen-saver");
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  const x = display.workArea.x + display.workArea.width - size.width - WIDGET_MARGIN;
  const y = display.workArea.y + display.workArea.height - size.height - WIDGET_MARGIN;
  mainWindow.setPosition(Math.round(x), Math.round(y));
}

// Encolhe/restaura a janela quando a transmissão fica ao vivo (widget compacto sempre-no-topo).
// Sem redimensionar à mão nesse modo — tamanho fixo, igual ao overlay de screen share do Discord.
ipcMain.on("window:set-widget-mode", (event, isLive: boolean) => {
  const win = resolveWindow(event);
  if (!win) return;
  if (isLive) {
    if (win.isMaximized()) win.unmaximize();
    if (win.isFullScreen()) win.setFullScreen(false);
    // setSize() é clampado pelo minWidth/minHeight definidos na criação da janela — sem abaixar o
    // mínimo primeiro, o widget nunca encolhia de verdade pro tamanho do widget.
    win.setMinimumSize(WIDGET_BASE.width, WIDGET_BASE.height);
    applyWidgetBounds(win);
    isWidgetMode = true;
  } else {
    isWidgetMode = false;
    win.setAlwaysOnTop(false);
    win.setVisibleOnAllWorkspaces(false);
    win.setResizable(true);
    win.setMinimumSize(NORMAL_MIN_SIZE.width, NORMAL_MIN_SIZE.height);
    win.setSize(NORMAL_SIZE.width, NORMAL_SIZE.height);
    win.center();
  }
});

// Preview ligado/desligado no widget — cresce/encolhe pra cima, mantendo a borda de baixo onde o
// usuário deixou (o widget pode ter sido arrastado). Mesma ordem do applyWidgetBounds: destrava,
// redimensiona, trava.
ipcMain.on("window:set-widget-preview", (event, on: boolean) => {
  widgetPreview = on === true;
  const win = resolveWindow(event);
  if (!win || !isWidgetMode || win.isFullScreen()) return;
  const bounds = win.getBounds();
  const size = widgetSize();
  win.setResizable(true);
  win.setBounds({ x: bounds.x, y: bounds.y + bounds.height - size.height, width: size.width, height: size.height });
  win.setResizable(false);
});

// Expande a janela temporariamente enquanto o seletor de fonte tá aberto — a grade de
// telas/janelas precisa de mais espaço que a janela normal do app pra não ficar espremida.
// Também é usado pra trocar de fonte com a transmissão já ao vivo (a partir do widget).
ipcMain.on("window:set-picker-mode", (event, open: boolean) => {
  const win = resolveWindow(event);
  if (!win) return;
  if (open) {
    // Se vier do modo widget (troca de fonte ao vivo), a janela tá resizable:false — precisa
    // destravar ANTES de redimensionar (mesmo bug de ordem citado em applyWidgetBounds).
    win.setResizable(true);
    win.setAlwaysOnTop(false);
    win.setVisibleOnAllWorkspaces(false);
    win.setMinimumSize(NORMAL_MIN_SIZE.width, NORMAL_MIN_SIZE.height);
    win.setSize(PICKER_SIZE.width, PICKER_SIZE.height);
    win.center();
  } else if (isWidgetMode) {
    // Voltando de uma troca de fonte ao vivo — reaplica o widget em vez do tamanho normal.
    win.setMinimumSize(WIDGET_BASE.width, WIDGET_BASE.height);
    applyWidgetBounds(win);
  } else {
    win.setSize(NORMAL_SIZE.width, NORMAL_SIZE.height);
    win.center();
  }
});

// Aba "Assistir" (tarefa B5): abre o VIEWER WEB da sala numa janela própria em vez de manter um
// player paralelo no app — o player antigo do desktop só falava LiveKit (sala nativa e sala com
// senha não abriam) e tinha ficado bem atrás do viewer web (qualidade, áudio sincronizado,
// estatísticas, tela cheia). Um player só, mantido num lugar só. Conteúdo remoto: janela isolada
// (sandbox, sem preload/Node), navegação presa à origem do viewer, links externos no navegador.
const viewerWindows = new Set<BrowserWindow>();

ipcMain.on("viewer:open", (_event, rawUrl: unknown) => {
  if (typeof rawUrl !== "string") return;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return;

  const existing = [...viewerWindows].find((w) => w.webContents.getURL() === url.href);
  if (existing) {
    existing.focus();
    return;
  }

  const viewer = new BrowserWindow({
    width: 1280,
    height: 760,
    minWidth: 480,
    minHeight: 300,
    backgroundColor: "#0e0f13",
    icon: ICON_PATH,
    autoHideMenuBar: true,
    title: "ScreenShare — Assistir",
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      autoplayPolicy: "no-user-gesture-required",
    },
  });
  viewerWindows.add(viewer);
  viewer.on("closed", () => viewerWindows.delete(viewer));
  viewer.webContents.setWindowOpenHandler((details) => {
    openExternalSafe(details.url);
    return { action: "deny" };
  });
  viewer.webContents.on("will-navigate", (navEvent, target) => {
    if (new URL(target).origin !== url.origin) {
      navEvent.preventDefault();
      shell.openExternal(target);
    }
  });
  viewer.webContents.on("before-input-event", (_e, input) => {
    if (input.type === "keyDown" && input.key === "F12") viewer.webContents.toggleDevTools();
  });
  viewer.loadURL(url.href);
});

ipcMain.on("tray:set-status", (_event, isLive: unknown, viewerCount: unknown, viewerUrl: unknown) => {
  trayLive = isLive === true;
  trayViewers = typeof viewerCount === "number" ? viewerCount : 0;
  trayViewerUrl = trayLive && typeof viewerUrl === "string" ? viewerUrl : null;
  // Transmissão acabou com o app escondido na bandeja — volta a janela, senão o app some de vez.
  if (!trayLive && mainWindow && !mainWindow.isVisible()) showMainWindow();
  rebuildTrayMenu();
  setDiscordStreaming(trayLive, trayViewerUrl, trayViewers);
});

// Nome do perfil do Windows (conta logada) — sugestão opcional de nome de sala. É o nome da pessoa,
// então só é usado se ela ligar a opção (ver HomePage), e nunca sai do PC por outro caminho.
ipcMain.handle("discord:user-name", () => getDiscordUserName());

ipcMain.handle("system:user-name", () => {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
});

// Clipboard via Electron nativo — mais confiável que navigator.clipboard quando a janela
// não está em foco (acontece direto no modo widget).
ipcMain.handle("clipboard:write-text", (_event, text: string) => {
  clipboard.writeText(text);
});

// Miniatura do seletor: tiles têm ~240px de largura lógica (até ~360px físicos em 150% de escala).
const THUMBNAIL_SIZE = { width: 384, height: 240 };
const THUMBNAIL_JPEG_QUALITY = 78;
let lastScreenSources: { id: string; name: string; type: "screen" | "window"; thumbnailDataUrl: string; appIconDataUrl: string | null }[] = [];

// Fontes de captura (monitores/janelas) — substitui o diálogo padrão do getDisplayMedia por
// uma lista que a própria UI do app renderiza, sem passar pela permissão do browser.
ipcMain.handle("capture:list-sources", async (_event, options?: { windowsOnly?: boolean; screensOnly?: boolean }) => {
  const windowsOnly = options?.windowsOnly === true;
  const screensOnly = !windowsOnly && options?.screensOnly === true;
  // Bug real (relatado trocando de fonte AO VIVO com Monitor 1 compartilhado via pipeline nativo):
  // só "Tela cheia" aparecia na aba "Telas" do seletor, os monitores individuais sumiam. Causa:
  // `desktopCapturer.getSources({types:["screen"]})` do Chromium tenta capturar UMA miniatura POR
  // MONITOR usando a mesma API de Desktop Duplication (DXGI) que o `CaptureCore` nativo já está
  // segurando ATIVA em Monitor 1 (o picker lista fontes ANTES de parar a captura atual — só o
  // handler de `swap-source`, chamado DEPOIS de escolher, para a captura velha). Duplication não é
  // livre pra múltiplos consumidores por output (nem sempre, mas na prática colide) — Chromium
  // falha em enumerar por monitor e cai pro pseudo-source único "Entire Screen"/"Tela cheia" que
  // representa a área virtual inteira. Solução: soltar a duplication NOSSA por um instante (só o
  // capture, não o encoder/transporte/sessões — essas não dependem da captura, só recebem bytes)
  // enquanto o Chromium enumera, e retomar a MESMA fonte de antes logo em seguida — janela curta o
  // bastante (só a duração do próprio `getSources`) pra não derrubar viewers conectados, só perde
  // uns frames de vídeo nesse intervalo (mesmo tipo de gap tolerado por timeout normal no loop).
  // Atualização periódica das miniaturas de TELA vinda de um seletor aberto (ex.: segunda janela do
  // `dev:multi`) enquanto uma transmissão nativa de monitor está no ar: cada uma pararia a captura
  // por um instante (abaixo) — a cada poucos segundos isso vira vídeo engasgando/parado pros
  // espectadores. Devolve as últimas miniaturas de tela em vez de tirar novas.
  if (screensOnly && ntActive && ntMonitorIndex !== null) return lastScreenSources;
  const pauseNativeCapture = !windowsOnly && ntActive && ntMonitorIndex !== null && !!nativeCapture;
  if (pauseNativeCapture) nativeCapture!.stop();
  let sources;
  try {
    const getSources = () =>
      desktopCapturer.getSources({
        types: windowsOnly ? ["window"] : screensOnly ? ["screen"] : ["screen", "window"],
        thumbnailSize: THUMBNAIL_SIZE,
        fetchWindowIcons: !screensOnly,
      });
    // Clipe sem transmissão segura a Desktop Duplication do monitor principal — mesmo problema
    // descrito acima (só "Tela cheia" aparecia no seletor).
    // Atualização periódica só de telas (seletor aberto) devolve o cache, igual à transmissão
    // acima — senão o clipe ganharia um buraco a cada poucos segundos.
    if (screensOnly && clipStandby.isActive && lastScreenSources.length > 0) return lastScreenSources;
    sources = windowsOnly ? await getSources() : await clipStandby.withCapturePaused(getSources);
  } finally {
    if (pauseNativeCapture) nativeCapture!.start(ntMonitorIndex!);
  }
  const list = sources
    .filter((source) => {
      // Janelas sem UI real (utilitários invisíveis tipo helper de tray, processo de shutdown,
      // etc. — Raycast e alguns overlays de driver criam várias dessas) não têm conteúdo visual
      // nenhum pro DWM tirar miniatura — thumbnail vem completamente vazia. Filtra por ISSO
      // (genérico, qualquer app pode ter janelas assim), não por nome de app específico. Telas
      // sempre têm thumbnail válida, não são afetadas.
      if (source.id.startsWith("screen:")) return true;
      return !source.thumbnail.isEmpty();
    })
    .map((source) => ({
      id: source.id,
      name: source.name,
      type: source.id.startsWith("screen:") ? ("screen" as const) : ("window" as const),
      // JPEG em vez do PNG de toDataURL(): encode bem mais rápido na thread main e ~5x menos bytes
      // atravessando o IPC/decodificando no renderer — miniatura não precisa de transparência.
      thumbnailDataUrl: `data:image/jpeg;base64,${source.thumbnail.toJPEG(THUMBNAIL_JPEG_QUALITY).toString("base64")}`,
      // Ícone do app dono da janela — só existe pra fontes do tipo "window" (fetchWindowIcons:
      // true acima). Discord mostra isso sobre a miniatura, ajuda a reconhecer a janela mais rápido.
      appIconDataUrl: source.appIcon && !source.appIcon.isEmpty() ? source.appIcon.toDataURL() : null,
    }));
  if (!windowsOnly) lastScreenSources = list.filter((source) => source.type === "screen");
  return list;
});

// Miniaturas ao vivo do seletor de fonte (ver addon.cpp `ThumbnailsUpdate`) — o renderer manda o
// retângulo de cada tile de janela (pixels físicos da área cliente) e a área visível; lista vazia
// some com todas.
type ThumbRect = { x: number; y: number; w: number; h: number };
const isFiniteRect = (r: unknown): r is ThumbRect =>
  !!r && typeof r === "object" && ["x", "y", "w", "h"].every((k) => Number.isFinite((r as Record<string, unknown>)[k]));
ipcMain.on("capture:live-thumbnails", (event, items: unknown, clip: unknown) => {
  if (!nativeCapture) return;
  const win = resolveWindow(event);
  if (!win || !Array.isArray(items) || !isFiniteRect(clip)) return;
  const valid = items.filter(
    (i): i is ThumbRect & { hwnd: number } => isFiniteRect(i) && Number.isFinite((i as { hwnd?: unknown }).hwnd),
  );
  if (valid.length === 0) {
    nativeCapture.thumbnailsClear();
    return;
  }
  const handle = win.getNativeWindowHandle();
  const destHwnd = Number(handle.length >= 8 ? handle.readBigUInt64LE(0) : handle.readUInt32LE(0));
  nativeCapture.thumbnailsUpdate(destHwnd, valid, clip);
});

// Janelas de topo abertas agora (HWNDs) — o seletor compara com a lista anterior pra saber se
// precisa relistar fontes (relistar é caro, ver addon.cpp `ListTopLevelWindows`).
// Preview da própria transmissão (widget ao vivo) — só no pipeline nativo. Nunca espera a GPU (ver
// addon.cpp `CapturePreview`); null quando ainda não há frame pronto.
const PREVIEW_MAX_WIDTH = 320;
const PREVIEW_INTERVAL_MS = 66;
// A miniatura sai da worker da transmissão (usa o contexto D3D11, que é dela enquanto transmite) —
// liga sob demanda e desliga sozinha quando o widget para de pedir (preview fechado/escondido).
ipcMain.handle("capture:preview", () => {
  if (!ntActive || !ntWorker) return null;
  ntPreviewRequestedAt = Date.now();
  if (!ntPreviewOn) {
    ntPreviewOn = true;
    ntWorker.postMessage("preview-on");
    const idle = setInterval(() => {
      if (ntActive && ntWorker && Date.now() - ntPreviewRequestedAt < 1000) return;
      clearInterval(idle);
      ntWorker?.postMessage("preview-off");
      ntPreviewOn = false;
      ntPreviewFrame = null;
    }, 1000);
  }
  return ntPreviewFrame;
});

// Clipe sem transmissão gravando: miniatura ao vivo do monitor dele pro seletor de telas (ver
// ClipStandby.requestPreview). null = sem standby / primeiro quadro ainda não saiu.
ipcMain.handle("clip:standby-preview", () => clipStandby.requestPreview());

ipcMain.handle("capture:top-level-windows", () => nativeCapture?.listTopLevelWindows() ?? []);
// Assinatura barata dos monitores (id + área) — o seletor só refaz a print das telas quando ela muda.
ipcMain.handle("capture:display-signature", () =>
  screen
    .getAllDisplays()
    .map((d) => `${d.id}:${d.bounds.x},${d.bounds.y},${d.bounds.width}x${d.bounds.height}`)
    .join("|"),
);

// Captura nativa (DXGI Desktop Duplication + Direct3D 11) — alternativa ao WGC-via-Chromium do
// `desktopCapturer` acima. Ver docs/NATIVE_CAPTURE.md. Só existe em Windows; carregamento com
// try/catch pra cair de volta pro desktopCapturer padrão em qualquer plataforma/ambiente onde o
// addon não tenha sido compilado (ex.: macOS/Linux, ou build sem as ferramentas de C++).
interface NativeMonitor {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface NativeFrame {
  width: number;
  height: number;
  buffer: Buffer;
  accessLost?: boolean;
  // Device D3D11 morreu de vez (TDR) — diferente de accessLost (sessão de duplicação morta mas
  // device sobrevive, dá pra Stop()+Start() de novo). Aqui NENHUMA chamada D3D11/NVENC seguinte
  // é segura — ver AcquireResult::DeviceLost em CaptureCore.h.
  deviceLost?: boolean;
}

// Stream de vídeo de uma sessão = qualidade × codec. "high"/"low" = codec principal da transmissão;
// "-h264" = encoder H.264 paralelo pra quem não decodifica HEVC/AV1 (tarefa D1).
type NativeStreamKey = "high" | "low" | "high-h264" | "low-h264";

interface NativeCaptureAddon {
  initialize(): boolean;
  listMonitors(): NativeMonitor[];
  start(monitorIndex: number): boolean;
  // Backend WGC (Windows.Graphics.Capture) — captura UMA janela específica em vez do monitor
  // inteiro (DXGI Desktop Duplication, usado por `start()`, não consegue isolar janela). `hwnd`
  // é o handle da janela (extraído do id do desktopCapturer — ver `extractHwndFromSourceId`
  // abaixo). Ver docs/NATIVE_CAPTURE.md §Backend Abstrato / WindowCaptureCore.h.
  startWindow(hwnd: number): boolean;
  stop(): void;
  // Device-lost (TDR, tarefa D2): solta encoders + backends de captura e cria device D3D11 novo.
  // Sessões de transporte continuam. Depois disso: religar fonte + encoders. Ver addon.cpp.
  resetCaptureDevice(): boolean;
  // Encoder genérico por stream (D1 usa pros "-h264"). `initEncoderTier` falha se o codec ativo
  // não for exatamente o pedido.
  initEncoderTier(tier: NativeStreamKey, fps: number, bitrateBps: number, codec: "h264" | "hevc" | "av1"): boolean;
  destroyEncoderTier(tier: NativeStreamKey): void;
  hasEncoderTier(tier: NativeStreamKey): boolean;
  encodeCurrentFrameTier(tier: NativeStreamKey): Buffer[];
  acquireFrame(timeoutMs: number): NativeFrame | null;
  // Mesma captura, sem o readback GPU→CPU (Map+memcpy de um frame inteiro) — usado pelo loop do
  // transporte nativo, que só precisa da textura composta (encodeCurrentFrame lê ela direto da
  // GPU). Sem width/height/buffer, só accessLost/deviceLost/windowClosed/ok.
  acquireFrameGpuOnly(timeoutMs: number): {
    ok?: boolean;
    accessLost?: boolean;
    deviceLost?: boolean;
    windowClosed?: boolean;
    // Só no caminho de janela (WGC) — janela redimensionou desde o frame anterior. `width`/
    // `height` vêm junto quando `true`. Quem recebe precisa reiniciar o(s) encoder(es) NVENC (não
    // aceitam mudar resolução em sessão) — ver transportWorker.ts.
    resized?: boolean;
    width?: number;
    height?: number;
  } | null;
  setCursorEnabled(enabled: boolean): void;
  // Captura de JANELA: prioridade de GPU "tempo real" pro app capturado (ver addon.cpp e
  // `tickAppGpuBoost`). Retorna false se não tem árvore de processo rastreada.
  setCapturedAppGpuBoost(enabled: boolean): boolean;
  // Miniaturas AO VIVO do seletor (DWM thumbnails desenhadas por cima da janela do app) e lista
  // barata de janelas de topo — ver addon.cpp `ThumbnailsUpdate`/`ListTopLevelWindows`.
  thumbnailsUpdate(destHwnd: number, items: { hwnd: number; x: number; y: number; w: number; h: number }[], clip: { x: number; y: number; w: number; h: number }): void;
  thumbnailsClear(): void;
  listTopLevelWindows(): number[];
  // Retângulo visível de uma janela (pixels físicos) — overlay de pings do host. Addon antigo não tem.
  getWindowFrameBounds?(hwnd: number): { x: number; y: number; width: number; height: number } | null;
  // SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) no HWND raiz — devolve a afinidade aplicada (-1 = falhou).
  setExcludeFromCapture?(hwnd: number): number;
  // Miniatura RGBA da textura composta (downscale por mipmap na GPU) — preview do widget ao vivo.
  capturePreview(maxWidth: number): { width: number; height: number; data: Buffer } | null;
  // Encoder NVENC (Fase 3) — opera sobre a captura já em andamento (mesmo device/dimensões do
  // CaptureCore). Ver addon.cpp: InitEncoder/EncodeCurrentFrame/ForceKeyframe/SetEncoderBitrate.
  // `codec` opcional ("h264"/"hevc", padrão "h264") é o PEDIDO — cascata de fallback interna
  // (EncoderCore::Initialize) pode degradar pra H.264 sozinha (GPU/MFT sem suporte a HEVC).
  // `getActiveCodec()` diz o que realmente ficou ativo depois dessa chamada.
  initEncoder(fps: number, bitrateBps: number, codec?: "h264" | "hevc" | "av1"): boolean;
  // Segundo encoder independente, tier "low" do simulcast (Sprint 27, ver docs/NATIVE_CAPTURE.md
  // Fase 4 "Simulcast") — MESMA resolução do encoder "high" (`initEncoder`), só `fps`/`bitrateBps`
  // mais baixos (perfil fixo, ver SIMULCAST_LOW_* em types/stream.ts). `codec` TEM que ser o
  // mesmo já resolvido pro "high" (`getActiveCodec()`), não faz sentido codec diferente por tier.
  initEncoderLow(fps: number, bitrateBps: number, codec?: "h264" | "hevc" | "av1"): boolean;
  // true quando NVENC não inicializou e caiu pro fallback de software (Media Foundation, ver
  // SoftwareEncoderCore.cpp) — bem mais pesado em CPU, o host quer saber pra avisar o usuário.
  // Reflete só o encoder "high" (o "low" segue a mesma cascata, mas não tem HUD próprio ainda).
  isUsingSoftwareEncoder(): boolean;
  setEncoderFallbackLevel(level: 0 | 1 | 2): boolean;
  // Fallback via MFT de hardware (Quick Sync/AMF...) em vez de CPU — ver SoftwareEncoderCore.h.
  isUsingHardwareMft(): boolean;
  getMftDiag(): string;
  // Por que o NVENC não ficou de pé (aviso específico pro usuário, ex.: driver desatualizado).
  getNvencFailure(): "none" | "no-driver" | "driver-too-old" | "other" | "disabled";
  getActiveCodec(): "h264" | "hevc" | "av1";
  destroyEncoder(): void;
  destroyEncoderLow(): void;
  encodeCurrentFrame(): Buffer[];
  encodeCurrentFrameLow(): Buffer[];
  // `tier` (opcional, padrão "high") — qual dos dois encoders forçar keyframe.
  forceKeyframe(tier?: NativeStreamKey): void;
  // `forceKeyframe` (opcional, padrão true) — passar `false` no ajuste automático de
  // congestionamento (AIMD): forçar keyframe bem na hora que já tá represado piora em vez de
  // ajudar (bug real medido — ver docs/NATIVE_CAPTURE.md Fase 4 "Congestion control"). `tier`
  // (opcional, padrão "high") — cada tier tem seu próprio AIMD independente agora.
  setEncoderBitrate(bitrateBps: number, forceKeyframe?: boolean, tier?: NativeStreamKey): boolean;
  // Transporte nativo (libdatachannel, Fase 4) — mesclado neste mesmo addon, ver addon.cpp. 1
  // sessão POR ESPECTADOR (`viewerId`, gerado pelo backend na conexão WS — ver
  // backend/src/services/nativeWsRelay.ts) — é o "SFU" do projeto: cada sessão tem um TIER
  // ("high"/"low", Sprint 27/simulcast) e só recebe o frame codificado daquele tier
  // (`transportSendVideoFrame`), fan-out direto em C++.
  // `codec` TEM que ser o codec REALMENTE ativo do encoder (getActiveCodec()), não o pedido —
  // usado pra detectar keyframe certo no bitstream (ver TransportCore.cpp). `tier` (opcional,
  // padrão "high") — todo espectador novo entra em alta qualidade, troca depois via
  // `transportSetViewerTier` (ver "set-quality" no handler de mensagens WS abaixo).
  transportCreateSession(viewerId: string, stunUrls: string[], codec?: "h264" | "hevc" | "av1", tier?: NativeStreamKey): boolean;
  // Troca o tier de uma sessão JÁ ATIVA (não recria a conexão WebRTC) — força keyframe no encoder
  // do tier novo pra essa sessão não ficar sem decodificar até o próximo GOP.
  transportSetViewerTier(viewerId: string, tier: NativeStreamKey): boolean;
  // Fecha só a sessão desse espectador — os outros continuam recebendo o stream.
  transportCloseSession(viewerId: string): void;
  // Fecha TODAS as sessões — usado só ao parar a transmissão inteira, não no ciclo normal de um
  // espectador saindo.
  transportCloseAllSessions(): void;
  transportAddVideoChannel(viewerId: string): boolean;
  transportCreateOffer(viewerId: string): boolean;
  transportSetRemoteDescription(viewerId: string, sdp: string, type: string): boolean;
  transportAddRemoteCandidate(viewerId: string, candidate: string, mid: string): boolean;
  transportIsConnected(viewerId: string): boolean;
  // Quantos espectadores estão com sessão conectada agora (todos os tiers somados) — usado pro
  // contador no LiveCard.
  transportConnectedCount(): number;
  // Maior `bufferedAmount()` (bytes represados esperando a rede escoar) entre as sessões
  // conectadas de UM tier (`tier`, opcional, padrão "high") — sinal de congestionamento pro
  // bitrate adaptativo DAQUELE tier (ver docs/NATIVE_CAPTURE.md Fase 4 "Congestion control"/
  // "Simulcast" — cada tier tem AIMD independente agora). 0 = ninguém conectado nesse tier ou tudo
  // escoando bem.
  transportMaxBufferedAmount(tier?: NativeStreamKey): number;
  // Sinais de congestionamento de um tier (ver TransportCore.h "Controle de latência"):
  // `maxQueueDelayMs` = fila acima do RTT mínimo medida por ack do espectador, `droppedFrames` =
  // frames descartados por congestionamento desde a última leitura (zera ao ler).
  transportGetTierStats(tier: NativeStreamKey): { maxQueueDelayMs: number; droppedFrames: number; maxBufferedAmount: number };
  // Mesmos sinais, POR ESPECTADOR conectado (`droppedFrames` também zera ao ler) — o AIMD agrega
  // por tier aqui no main e rebaixa sozinho um espectador congestionado (ver `tickAimd`).
  transportGetViewerStats(): NativeViewerStats[];
  // Reencoda a última textura SE o tier tiver keyframe pendente (tela parada = sem frame novo pra
  // levar o keyframe pedido por espectador novo/troca de tier/`'K'`). Vazio se não tiver pendência.
  encodePendingKeyframe(tier: NativeStreamKey): Buffer[];
  // Jogo/app em tela cheia EXCLUSIVA (D3D) agora — captura não recebe frame nesse modo (B2).
  isExclusiveFullscreenActive(): boolean;
  // Relógio QPC (µs) — o MESMO dos `ptsUs` de áudio (ver QpcClock.h). Timestamps de vídeo saem
  // daqui pra ficarem sincronizáveis com o áudio no espectador.
  nowUs(): number;
  // `tier` diz de qual encoder veio esse frame — só é mandado pras sessões daquele tier.
  transportSendVideoFrame(tier: NativeStreamKey, data: Buffer, timestampUs: number): boolean;
  // Callbacks GLOBAIS (registrados 1x, não por sessão) — `viewerId` sempre vem primeiro, pra
  // saber de qual espectador é a mensagem (ver addon.cpp, `g_on*Tsfn`).
  transportOnLocalDescription(callback: (viewerId: string, sdp: string, type: string) => void): void;
  transportOnLocalCandidate(callback: (viewerId: string, candidate: string, mid: string) => void): void;
  transportOnStateChange(callback: (viewerId: string, state: string) => void): void;

  // Áudio (WASAPI process-loopback + mixer + Opus, ver AudioCaptureCore.h "mixer por app") —
  // caminho de MONITOR: mixa todo app tocando áudio, menos os executáveis de `excludedExeNames`
  // (Discord: quem tá na call ouviria a própria voz 2x) e o próprio app. `sources` = executáveis
  // sendo capturados agora.
  initAudioCapture(excludedExeNames: string[]): { ok: boolean; sources: string[] };
  // Caminho de JANELA — só a árvore de processos dona do HWND (ver
  // AudioCaptureCore::InitializeForWindow). Usado quando a fonte é uma janela (`ntHwnd` != null).
  initAudioCaptureForWindow(hwnd: number, excludedExeNames: string[]): { ok: boolean; sources: string[] };
  destroyAudioCapture(): void;
  // Troca a lista de exclusão ao vivo, sem reiniciar a captura. Devolve as fontes atuais.
  setAudioExcludedApps(excludedExeNames: string[]): string[];
  getAudioSources(): string[];
  // Apps com sessão de áudio agora (pra UI de silenciar) — `active` = tocando neste instante.
  listAudioApps(): { exe: string; active: boolean }[];
  // Diagnóstico do mixer desde a última leitura (ver AudioCaptureCore::TakeMixStats).
  getAudioMixStats(): { maxArrivalLagMs: number; lateSamples: number };
  // A partir daqui, cada pacote Opus vai da thread de áudio nativa DIRETO pras sessões conectadas,
  // com timestamp = captura − `startUs` (mesma origem do vídeo).
  startAudioForwarding(startUs: number): boolean;
  // Só pra harness/diagnóstico (sem `startAudioForwarding`): pacotes acumulados desde a última
  // chamada — `ptsUs` no relógio de `nowUs()`, instante real de captura.
  pollAudioPackets(): { data: Buffer; ptsUs: number }[];
  transportAddAudioChannel(viewerId: string): boolean;
  // Áudio não tem tier — manda pra TODAS as sessões que abriram canal de áudio.
  transportSendAudioFrame(data: Buffer, timestampUs: number): boolean;
  // Diagnóstico (ver AudioCaptureCore::LastRms) — amplitude média do PCM cru capturado desde o
  // último poll. Só pra validar ao vivo se um filtro de processo (exclude/include) tá cortando de
  // verdade, não é usado pra nada além de log.
  getAudioRms(): number;
  // Microsoft Store in-app update (StoreUpdate.cpp). Só funciona no pacote da Store — fora dela
  // rejeita (0x803F6101).
  storeCheckUpdates(hwnd: number): Promise<{ count: number; mandatory: boolean }>;
  storeInstallUpdates(hwnd: number, onProgress: (fraction: number) => void): Promise<string>;
}

let nativeCapture: NativeCaptureAddon | null = null;
const NATIVE_ADDON_PATH = join(__dirname, "../../native/capture-core/build/Release/capture_core.node");
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  nativeCapture = require(NATIVE_ADDON_PATH);
  if (!nativeCapture?.initialize()) {
    console.error("[native-capture] initialize() retornou false — addon carregou mas D3D11/DXGI falhou.");
    nativeCapture = null;
  } else {
    console.log("[native-capture] addon carregado e inicializado com sucesso.");
  }
} catch (err) {
  console.error("[native-capture] falha ao carregar o addon nativo, caindo pra desktopCapturer:", err);
  nativeCapture = null;
}

let captureFramePort: MessagePortMain | null = null;
let capturing = false;
// Contadores de estatística — resetados a cada `start()`, reportados pro renderer 1x/segundo
// (frequência baixa demais pra justificar o MessagePort de frames; vai por `webContents.send`
// normal mesmo).
let framesSinceStats = 0;
let timeoutsSinceStats = 0;
let lastStatsAt = 0;

function stopNativeCapture(): void {
  // Com o clipe em standby a captura é dele — não derruba (caminho antigo e standby são exclusivos).
  if (clipStandby.isActive && !capturing) return;
  const wasCapturing = capturing;
  capturing = false;
  if (captureFramePort) {
    captureFramePort.close();
    captureFramePort = null;
  }
  nativeCapture?.stop();
  if (wasCapturing) clipStandby.schedule(1500);
}

ipcMain.handle("native-capture:available", () => !!nativeCapture);

ipcMain.handle("native-capture:list-monitors", () => nativeCapture?.listMonitors() ?? []);

ipcMain.on("native-capture:set-cursor-enabled", (_event, enabled: boolean) => {
  nativeCapture?.setCursorEnabled(enabled);
});

// Loop de captura recursivo via setImmediate, NÃO setInterval de cadência fixa — testado em
// produção: com setInterval(cb, ~17ms) mirando 60fps, se `acquireFrame` retornasse ANTES do
// timeout (frame já pronto), o processo ficava ocioso esperando o próximo tick agendado em vez
// de já pedir o próximo frame — desperdiçando tempo morto entre capturas e limitando o FPS real
// abaixo do que o DXGI conseguiria entregar. `AcquireNextFrame` já bloqueia até `timeoutMs`
// esperando frame novo (ou retorna na hora se já tem um pronto), então reagendar assim que a
// chamada anterior volta já respeita o ritmo real de entrega sem dormir tempo extra à toa.
function runCaptureLoop(monitorIndex: number, win: BrowserWindow, timeoutMs: number): void {
  if (!capturing || !nativeCapture || !captureFramePort) return;

  const frame = nativeCapture.acquireFrame(timeoutMs);

  if (frame?.accessLost) {
    // Sessão de duplicação morreu (troca de resolução, prompt de UAC, GPU resetou) — tenta
    // recriar sozinho antes de desistir e avisar o renderer.
    nativeCapture.stop();
    if (!nativeCapture.start(monitorIndex)) {
      win.webContents.send("native-capture:error", "Captura nativa perdeu acesso ao monitor.");
      stopNativeCapture();
      return;
    }
  } else if (frame) {
    framesSinceStats++;

    // `frame.buffer` é um Buffer do Node — `.buffer` é o ArrayBuffer por trás dele. Buffers desse
    // tamanho (múltiplos MB) nunca vêm do pool interno do Node (só objetos pequenos, <4KB, são
    // fatiados de um pool compartilhado), então byteOffset é sempre 0 aqui — ainda assim uma
    // pequena verificação evita mandar lixo se isso mudar de comportamento algum dia.
    //
    // `MessagePortMain.postMessage` (lado Node/main) só aceita OUTROS MessagePortMain na lista de
    // transferência — não ArrayBuffer como o `postMessage` de browser normal. O ArrayBuffer ainda
    // atravessa via structured clone automático do Electron, só não é um transfer sem cópia; dado
    // o resto do pipeline já ter uma cópia GPU→CPU, mais uma cópia aqui é aceitável por agora.
    const buffer =
      frame.buffer.byteOffset === 0
        ? frame.buffer.buffer
        : frame.buffer.buffer.slice(frame.buffer.byteOffset, frame.buffer.byteOffset + frame.buffer.byteLength);

    captureFramePort.postMessage({ width: frame.width, height: frame.height, buffer });
  } else {
    // `frame === null` = timeout normal (tela sem mudança) — não é erro, só não tinha frame novo.
    timeoutsSinceStats++;
  }

  const now = Date.now();
  if (now - lastStatsAt >= 1000) {
    win.webContents.send("native-capture:stats", { fps: framesSinceStats, timeouts: timeoutsSinceStats });
    framesSinceStats = 0;
    timeoutsSinceStats = 0;
    lastStatsAt = now;
  }

  setImmediate(() => runCaptureLoop(monitorIndex, win, timeoutMs));
}

// `MessageChannelMain` em vez de mandar cada frame por `ipcMain`/`webContents.send` — frame de
// 1080p BGRA é ~8MB; serializar isso a 30-60x por segundo pelo canal de IPC normal (que faz
// structured clone) reintroduziria o mesmo tipo de bloqueio que travou o app na tentativa anterior
// de captura nativa (docs/POC-NATIVE-CAPTURE.md, arquivado). Transferir um ArrayBuffer por um
// MessagePort é só troca de dono do buffer, sem cópia de serialização.
ipcMain.on("native-capture:start", async (event, monitorIndex: number, targetFps: number) => {
  if (!nativeCapture) return;
  const win = resolveWindow(event);
  if (!win) return;

  await clipStandby.stop();
  stopNativeCapture();

  if (!nativeCapture.start(monitorIndex)) {
    win.webContents.send("native-capture:error", "Falha ao iniciar a captura nativa desse monitor.");
    return;
  }

  const { port1, port2 } = new MessageChannelMain();
  captureFramePort = port1;
  // MessagePortMain enfileira (ou descarta) mensagens até start() ser chamado explicitamente —
  // sem isso, todo postMessage() abaixo simplesmente nunca chega no outro lado, sem erro nenhum.
  captureFramePort.start();
  win.webContents.postMessage("native-capture:port", null, [port2]);

  capturing = true;
  framesSinceStats = 0;
  timeoutsSinceStats = 0;
  lastStatsAt = Date.now();
  const timeoutMs = Math.max(1, Math.round(1000 / Math.max(1, targetFps)));
  setImmediate(() => runCaptureLoop(monitorIndex, win, timeoutMs));
});

ipcMain.on("native-capture:stop", () => stopNativeCapture());

// Transporte nativo (libdatachannel, ver docs/NATIVE_CAPTURE.md Fase 4) — caminho opt-in que
// substitui LiveKit pro vídeo: DXGI (captura) → NVENC (encode, mesmo device, zero-copy) → RTP H.264
// direto pro espectador, sem o encoder por software do Chromium no meio (gargalo medido em
// produção: `qualityLimitationReason: "cpu"` sob carga de jogo). V1 = 1 espectador (sem SFU
// próprio ainda — `TransportCore` já modela 1 sessão por espectador, mas só uma é usada aqui).
//
// Mesclado no MESMO addon que a captura/encoder (era `transport-core` separado) — motivo
// histórico: uma tentativa de rodar captura+encode+envio inteiros numa thread nativa própria
// (StreamWorker) precisava chamar `TransportCore::SendVideoFrame` direto em C++, sem cruzar N-API
// por frame. Essa thread nunca virou o caminho de produção de verdade (o stutter que motivou ela
// era outro bug, já corrigido — ver docs/NATIVE_CAPTURE.md) e foi removida (Sprint 30), mas o
// addon continua mesclado (1 `.node` só) — sem motivo pra desfazer isso agora. O loop de
// captura+encode+envio roda mesmo é em JS (o loop da worker em transportWorker.ts),
// só a sinalização (SDP/ICE) cruza pra JS via `ThreadSafeFunction`.

interface NativeTransportStartArgs {
  roomId: string;
  backendUrl: string;
  hostSecret?: string;
  // Exatamente UM dos dois — monitor inteiro (DXGI) ou janela específica (WGC). O renderer decide
  // qual mandar (`nativeMonitorIndex` só existe em fontes tipo "screen", `hwnd` só em "window" —
  // ver SourcePicker.tsx/capture.ts).
  monitorIndex?: number;
  hwnd?: number;
  targetFps: number;
  bitrateBps: number;
  stunUrls: string[];
  showCursor: boolean;
  // Opcional (padrão "h264") — PEDIDO, não garantia (ver `getActiveCodec()`/cascata de fallback
  // em EncoderCore::Initialize, docs/NATIVE_CAPTURE.md Fase 3 "HEVC").
  codec?: "h264" | "hevc" | "av1";
}

ipcMain.handle("native-transport:available", () => !!nativeCapture);

let ntActive = false;
// Worker do loop quente da transmissão (ver transportWorker.ts) e a última miniatura que ela gerou
// pro preview do widget (`capture:preview`).
let ntWorker: import("worker_threads").Worker | null = null;
let ntWorkerExit: Promise<void> | null = null;
let ntWorkerStopSync: (() => void) | null = null;
let ntPreviewFrame: { width: number; height: number; data: Uint8Array } | null = null;
let ntPreviewRequestedAt = 0;
let ntPreviewOn = false;
let ntStatsInterval: ReturnType<typeof setInterval> | null = null;
// Sala/backend da transmissão nativa ativa — guardado só pra poder avisar o backend (DELETE) se o
// app fechar com uma transmissão no ar. Ver app.on("before-quit") mais abaixo: caminho nativo não
// tem NENHUMA rede de segurança do lado do backend (diferente do LiveKit, que detecta o host
// caindo via webhook + TTL) — sem isso aqui, fechar o app com a sala aberta deixava ela presa pra
// sempre (bug real, sala continuava aparecendo em "Assistir" depois do app fechado).
let ntRoomId: string | null = null;
let ntBackendUrl: string | null = null;
// Segredo do host da sala atual (POST /rooms) — exigido no WS `role=host` e no DELETE.
let ntHostSecret: string | null = null;
// WS de sinalização ativo (host) — UMA conexão pra transmissão inteira (não por espectador). Cada
// espectador negocia sua própria sessão TransportCore por cima dessa mesma conexão, roteado por
// `viewerId` (ver backend/src/services/nativeWsRelay.ts). Substitui o REST+polling antigo.
let ntWs: WebSocket | null = null;
let ntStunUrls: string[] = [];
// Guardados pra poder reiniciar o encoder em H.264 e recriar sessão sem precisar re-plumbar esses
// valores — ver o fallback de "viewer não decodifica HEVC" no handler de mensagens do WS abaixo.
let ntTargetFps = 30;
let ntBitrateBps = 0;
// Perfil FIXO do tier "low" do simulcast — hoisted pro escopo do módulo (era `const` local dentro
// do handler "native-transport:start") porque o handler novo de troca de fonte ao vivo
// ("native-transport:swap-source") também precisa reinicializar o encoder "low" e vive fora
// daquele closure.
const SIMULCAST_LOW_BITRATE_BPS = 800_000;
const SIMULCAST_LOW_FPS = 15;
// Guardado só pra poder re-Start() a mesma fonte depois de um `accessLost` (DXGI) — ver
// loop da worker (transportWorker.ts). Exatamente um dos dois é não-nulo por vez (mesma regra de
// `NativeTransportStartArgs`). Captura de janela nunca dá `accessLost` (só `windowClosed`,
// tratado como erro definitivo), então esse restart só se aplica quando `ntMonitorIndex` !== null.
let ntMonitorIndex: number | null = null;
let ntHwnd: number | null = null;

// Prioridade de GPU do app da JANELA capturada (ver addon.cpp `SetCapturedAppGpuBoost`). Bug real:
// jogo saturando a GPU em segundo plano + transmitindo uma janela do Chrome → o Chrome passa fome
// de GPU (medido: 11 frames em 8s, ou frames que chegam 0.4s+ velhos), o vídeo fica atrasado em
// relação ao áudio (que é CPU e segue no horário) já na fonte. "Tempo real" pro app capturado
// resolve — mas no PRÓPRIO jogo pesado derruba a captura (o DWM fica sem GPU), e não dá pra saber
// de antemão quem é o pesado (contador de GPU por processo do Windows não é confiável, ver
// addon.cpp). Então testa uma vez por fonte: mede 1s, liga ("trial"), mede 1s; se a taxa de frames
// caiu, desliga de vez pra essa fonte ("rejected").
let ntAppBoost: "off" | "trial" | "on" | "rejected" = "off";
let ntAppBoostBaseFps = 0;
let ntAppBoostSeconds = 0;

function resetAppGpuBoost(): void {
  ntAppBoost = "off";
  ntAppBoostBaseFps = 0;
  ntAppBoostSeconds = 0;
}

// 1x/s com os frames entregues pela captura no último segundo.
function tickAppGpuBoost(acquiredLastSecond: number): void {
  if (!nativeCapture) return;
  ntAppBoostSeconds++;
  if (ntAppBoost === "off") {
    // 1º segundo da fonte nova ainda tem o transitório da troca — mede o 2º.
    if (ntAppBoostSeconds >= 2 && nativeCapture.setCapturedAppGpuBoost(true)) {
      ntAppBoost = "trial";
      ntAppBoostBaseFps = acquiredLastSecond;
    }
  } else if (ntAppBoost === "trial") {
    // Caiu = o app capturado é quem satura a GPU. Base quase zero = tela parada (ou app já sem
    // GPU nenhuma), não dá pra concluir nada — mantém.
    if (ntAppBoostBaseFps >= 5 && acquiredLastSecond < ntAppBoostBaseFps * 0.85) {
      nativeCapture.setCapturedAppGpuBoost(false);
      ntAppBoost = "rejected";
    } else {
      ntAppBoost = "on";
    }
  }
}

// `monitorIndex` OU `hwnd` (nunca os dois) — decide o backend nativo certo (DXGI/monitor vs
// WGC/janela, ver addon.cpp `Start`/`StartWindow`).
function startNativeCaptureSource(monitorIndex?: number, hwnd?: number): boolean {
  if (!nativeCapture) return false;
  if (hwnd !== undefined) return nativeCapture.startWindow(hwnd);
  if (monitorIndex !== undefined) return nativeCapture.start(monitorIndex);
  return false;
}

// Extraído de dentro de "native-transport:start" pra ser reaproveitado por
// "native-transport:swap-source" também (bug real: trocar de fonte ao vivo trocava o vídeo mas
// nunca reiniciava a captura de áudio — o filtro de exclusão/inclusão por processo continuava
// vinculado à fonte ANTERIOR, então o áudio de quem já tinha saído da transmissão continuava
// vazando, ou o áudio de uma janela nova compartilhada não ficava isolado). Mesma lógica de sempre:
// janela usa INCLUDE (só a árvore daquele processo), monitor usa EXCLUDE (candidatos conhecidos de
// app com efeito de áudio, ver `NATIVE_AUDIO_EXCLUDE_CANDIDATES`). Nunca bloqueia a transmissão se
// falhar — só fica sem áudio, mesmo comportamento de sempre.
function startNativeAudioForSource(hwnd?: number): void {
  if (!nativeCapture) return;
  const excluded = loadAudioExcludedApps();
  const result =
    hwnd !== undefined ? nativeCapture.initAudioCaptureForWindow(hwnd, excluded) : nativeCapture.initAudioCapture(excluded);
  ntAudioActive = result.ok;
  if (!ntAudioActive) {
    console.warn("[native-transport] captura de áudio nativa não iniciou — transmissão segue sem áudio.");
    return;
  }
  // Pacotes saem da thread de áudio nativa direto pro transporte (não passam pelo loop JS — ver
  // AudioCaptureCore.h), com timestamp relativo à MESMA origem do vídeo.
  nativeCapture.startAudioForwarding(ntStartUs);
  console.log(
    `[native-transport] áudio nativo ativo (${hwnd !== undefined ? "janela" : "monitor"}) — capturando [${result.sources.join(", ")}], silenciados [${excluded.join(", ")}].`,
  );
}

// Clipe dos últimos N segundos (EXPERIMENTAL, desligado por padrão — ver clipRecorder.ts).
const clipRecorder = new ClipRecorder(
  (status) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send("clip:status", status);
clipRecorder.otherScreenPreviews = CLIP_STANDBY_AT_LAUNCH;
  },
  // Clipe salvo: o renderer toca o som de confirmação e atualiza a aba "Clipes".
  (path) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send("clip:saved", path, "capture");
  },
  () => ntHwnd,
);
ipcMain.handle("clip:get-status", () => clipRecorder.status());
ipcMain.handle("clip:update-settings", async (_event, patch: Partial<ClipSettings>) => {
  // Com o standby gravando, a worker para enquanto o encoder do clipe muda (ver clipStandby.ts).
  await clipStandby.withWorkerPaused(async () => clipRecorder.updateSettings(patch ?? {}));
  await clipStandby.sync();
  return clipRecorder.status();
});

// Clipe sem transmissão (desligado por padrão) — ver clipStandby.ts.
const clipStandby = new ClipStandby({
  addon: () => nativeCapture as unknown as (StandbyAddon & ClipAddon) | null,
  addonPath: NATIVE_ADDON_PATH,
  recorder: clipRecorder,
  captureBusy: () => ntActive || capturing,
  onStart: () => {
    ntHwnd = null;
  },
});
// Aba "Clipes": arquivos já salvos (mais novo primeiro) com miniatura do próprio shell do Windows.
ipcMain.handle("clip:list", () => clipRecorder.listClips());
ipcMain.handle("clip:open", (_event, path: unknown) => {
  if (typeof path === "string" && clipRecorder.isClipPath(path)) void shell.openPath(path);
});
ipcMain.handle("clip:show", (_event, path: unknown) => {
  if (typeof path === "string" && clipRecorder.isClipPath(path)) shell.showItemInFolder(path);
});
ipcMain.handle("clip:delete", async (_event, path: unknown) => {
  if (typeof path !== "string" || !clipRecorder.isClipPath(path)) return false;
  await shell.trashItem(path);
  return true;
});
// Editor de clipes: salva SEMPRE como arquivo novo (o original fica intacto).
ipcMain.handle("clip:save", () => clipRecorder.saveClip());
ipcMain.handle("clip:save-edited", async (_event, name: unknown, data: unknown) => {
  if (typeof name !== "string" || !(data instanceof Uint8Array)) return null;
  const path = await clipRecorder.saveEditedClip(name, data);
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send("clip:saved", path, "edit");
  return path;
});
ipcMain.handle("clip:duplicate", async (_event, path: unknown, name: unknown) => {
  if (typeof path !== "string" || typeof name !== "string" || !clipRecorder.isClipPath(path)) return null;
  const out = await clipRecorder.duplicateClip(path, name);
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send("clip:saved", out, "edit");
  return out;
});
ipcMain.handle("clip:rename", async (_event, path: unknown, name: unknown) => {
  if (typeof path !== "string" || typeof name !== "string" || !clipRecorder.isClipPath(path)) return null;
  return clipRecorder.renameClip(path, name);
});
ipcMain.handle("clip:open-folder", async () => {
  const dir = clipRecorder.clipsDir();
  mkdirSync(dir, { recursive: true });
  await shell.openPath(dir);
});

// Lista de apps silenciados na transmissão (nome do executável) — persistida no `userData` porque
// é preferência de máquina (que apps o usuário tem/usa), não de uma transmissão específica.
// Padrão: Discord (todas as variantes — quem tá na call ouviria a própria voz/a dos outros 2x) e
// NVIDIA Broadcast (proxy de áudio: o que ele renderiza é a call/retorno de microfone processados;
// com o mixer por app o áudio de ORIGEM dos outros apps entra direto, sem passar por ele — ver
// AudioCaptureCore.h).
const DEFAULT_AUDIO_EXCLUDED_APPS = ["Discord.exe", "DiscordPTB.exe", "DiscordCanary.exe", "NVIDIA Broadcast.exe"];

function audioSettingsPath(): string {
  return join(app.getPath("userData"), "audio-settings.json");
}

function loadAudioExcludedApps(): string[] {
  try {
    const parsed = JSON.parse(readFileSync(audioSettingsPath(), "utf-8")) as { excludedApps?: unknown };
    if (Array.isArray(parsed.excludedApps) && parsed.excludedApps.every((x) => typeof x === "string")) {
      return parsed.excludedApps as string[];
    }
  } catch {
    // Arquivo não existe ainda (primeira execução) ou corrompido — cai no padrão.
  }
  return DEFAULT_AUDIO_EXCLUDED_APPS;
}

function saveAudioExcludedApps(excludedApps: string[]): void {
  try {
    writeFileSync(audioSettingsPath(), JSON.stringify({ excludedApps }, null, 2));
  } catch (err) {
    console.error("[native-audio] falha ao salvar apps silenciados:", err);
  }
}

// Apps com sessão de áudio agora + os já silenciados (mesmo que não estejam tocando), pra UI montar
// a lista de "silenciar app" — ver SettingsForm.
ipcMain.handle("native-audio:list-apps", () => {
  const excluded = loadAudioExcludedApps();
  const apps = nativeCapture?.listAudioApps() ?? [];
  const byName = new Map<string, { exe: string; active: boolean; excluded: boolean }>();
  for (const appInfo of apps) {
    byName.set(appInfo.exe.toLowerCase(), { ...appInfo, excluded: excluded.some((e) => e.toLowerCase() === appInfo.exe.toLowerCase()) });
  }
  for (const exe of excluded) {
    if (!byName.has(exe.toLowerCase())) byName.set(exe.toLowerCase(), { exe, active: false, excluded: true });
  }
  return [...byName.values()];
});

// Aplica AO VIVO se tiver transmissão nativa com áudio ativo (o mixer tira/põe a fonte na hora,
// sem reiniciar nada) e salva pra próximas transmissões.
ipcMain.handle("native-audio:set-excluded", (_event, excludedApps: unknown) => {
  if (!Array.isArray(excludedApps) || !excludedApps.every((x) => typeof x === "string")) return false;
  const list = (excludedApps as string[]).map((x) => x.trim()).filter((x) => x.length > 0 && x.length < 260);
  saveAudioExcludedApps(list);
  if (ntAudioActive) nativeCapture?.setAudioExcludedApps(list);
  return true;
});
// Codec ATIVO agora (pode ter degradado de HEVC pra H.264 em qualquer momento — cascata de
// fallback do encoder, ou fallback por decode do primeiro viewer). Toda sessão NOVA usa esse
// valor. Só tenta o fallback HEVC→H.264 UMA vez por transmissão.
let ntActiveCodec: "h264" | "hevc" | "av1" = "h264";

// Payload de "native-transport:encoder" — o que ficou de pé no encoder "high" (ver EncoderCore).
function encoderInfo() {
  return {
    software: nativeCapture?.isUsingSoftwareEncoder() ?? false,
    hardwareMft: nativeCapture?.isUsingHardwareMft() ?? false,
    nvencFailure: nativeCapture?.getNvencFailure() ?? "none",
    codec: ntActiveCodec,
  };
}
let ntCodecFallbackDone = false;
interface NativeViewerStats {
  viewerId: string;
  tier: NativeStreamKey;
  queueDelayMs: number;
  droppedFrames: number;
  bufferedAmount: number;
}
// Espectadores rebaixados pra "low" AUTOMATICAMENTE pelo AIMD (rede deles não aguentava o "high")
// — ver `tickAimd`. Escolha manual de qualidade ("set-quality") tira daqui.
const ntAutoDemoted = new Set<string>();
// Sessões em "disconnected" esperando voltar antes de serem fechadas (ver transportOnStateChange).
const ntDisconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
const NT_DISCONNECT_GRACE_MS = 10_000;
// Espectadores com sessão aberta agora e o tier de cada um — necessário pra renegociar TODO MUNDO
// quando o codec da transmissão cai pra H.264 (ver handler de "answer").
const ntViewerTiers = new Map<string, "high" | "low">();
// Espectadores no stream H.264 paralelo (D1) — não decodificam o codec principal (HEVC/AV1).
const ntViewerCompat = new Set<string>();

function streamKeyFor(viewerId: string, tier: "high" | "low"): NativeStreamKey {
  return ntViewerCompat.has(viewerId) ? (tier === "high" ? "high-h264" : "low-h264") : tier;
}

// Encoders H.264 paralelos só existem enquanto tiver espectador neles (NVENC tem limite de
// sessões simultâneas em GPU de consumo, e cada encode extra custa GPU).
function ensureCompatEncoders(): boolean {
  if (!nativeCapture) return false;
  if (nativeCapture.hasEncoderTier("high-h264")) return true;
  if (!nativeCapture.initEncoderTier("high-h264", ntTargetFps, ntBitrateBps, "h264")) return false;
  if (!nativeCapture.initEncoderTier("low-h264", SIMULCAST_LOW_FPS, SIMULCAST_LOW_BITRATE_BPS, "h264")) {
    console.warn("[native-transport] falha ao criar encoder H.264 paralelo 'low' — espectadores H.264 ficam só no 'high'.");
  }
  console.log("[native-transport] encoders H.264 paralelos criados (espectador sem suporte ao codec principal).");
  return true;
}

function releaseCompatEncodersIfUnused(): void {
  if (ntViewerCompat.size > 0 || !nativeCapture?.hasEncoderTier("high-h264")) return;
  nativeCapture.destroyEncoderTier("high-h264");
  nativeCapture.destroyEncoderTier("low-h264");
  console.log("[native-transport] último espectador H.264 saiu — encoders paralelos liberados.");
}

// Fonte/tamanho/device mudou: os encoders paralelos precisam nascer de novo no device e tamanho
// atuais, igual os principais. Sem espectador H.264, não faz nada.
function restartCompatEncoders(): void {
  if (!nativeCapture) return;
  // Mesmo gatilho (fonte/tamanho/device novos) vale pro encoder do clipe.
  clipRecorder.onEncodersRestarted();
  nativeCapture.destroyEncoderTier("high-h264");
  nativeCapture.destroyEncoderTier("low-h264");
  if (ntViewerCompat.size > 0 && !ensureCompatEncoders()) {
    console.warn("[native-transport] encoders H.264 paralelos não voltaram — espectadores H.264 ficam sem vídeo.");
  }
}

// Espectador saiu/caiu: tira de todos os registros (e libera os encoders paralelos se era o último).
function forgetViewer(viewerId: string): void {
  ntViewerTiers.delete(viewerId);
  ntAutoDemoted.delete(viewerId);
  ntViewerCompat.delete(viewerId);
  ntIce.forget(viewerId);
  releaseCompatEncodersIfUnused();
}

// Áudio nativo ativo na transmissão atual (ver `startNativeAudioForSource`/AudioCaptureCore.h).
let ntAudioActive = false;
// Origem (QPC µs, `nativeCapture.nowUs()`) dos timestamps de vídeo e áudio da transmissão atual.
let ntStartUs = 0;

// Diagnóstico do pipeline nativo (ver backend/src/routes/telemetry.ts) — o vídeo vai direto pro
// espectador, então sem isso uma transmissão que falha não deixa rastro nenhum no servidor.
// Contadores acumulados da transmissão inteira; UM relatório por motivo por transmissão (falha
// detectada ou fim), nunca periódico.
function freshNativeTelemetry() {
  return {
    sessionId: Math.random().toString(36).slice(2, 10),
    startedAt: Date.now(),
    reasons: new Set<string>(),
    counters: {
      wsOpens: 0,
      framesAcquired: 0,
      acquireTimeouts: 0,
      encodedPackets: 0,
      emptyEncodeCalls: 0,
      sendOk: 0,
      sendFail: 0,
      bytesEncoded: 0,
      sessionsCreated: 0,
      sessionCreateFailures: 0,
      sessionsConnected: 0,
      sessionsFailed: 0,
      deviceLost: 0,
    },
  };
}
let ntTelemetry = freshNativeTelemetry();
// Candidatos ICE por espectador (tipo/protocolo, sem IP) — ver iceTelemetry.ts.
let ntIce = new IceTelemetry();
// Por espectador: timer "canal conectado mas nenhum frame saiu" (ver transportOnStateChange).
const ntNoDataTimers = new Map<string, ReturnType<typeof setTimeout>>();
const NT_NO_DATA_REPORT_MS = 10_000;

function sendNativeTelemetry(reason: string, extra: Record<string, string | number | boolean | null> = {}): Promise<void> {
  if (!ntRoomId || !ntBackendUrl || ntTelemetry.reasons.has(reason)) return Promise.resolve();
  ntTelemetry.reasons.add(reason);
  const info = encoderInfo();
  const body = {
    role: "host",
    source: "desktop",
    reason,
    sessionId: ntTelemetry.sessionId,
    data: {
      ...ntTelemetry.counters,
      elapsedMs: Date.now() - ntTelemetry.startedAt,
      appVersion: app.getVersion(),
      codec: info.codec,
      softwareEncoder: info.software,
      hardwareMft: info.hardwareMft,
      nvencFailure: String(info.nvencFailure).slice(0, 200),
      mftDiag: (nativeCapture?.getMftDiag?.() ?? "").slice(0, 290),
      targetFps: ntTargetFps,
      bitrateBps: ntBitrateBps,
      captureKind: ntHwnd !== null ? "window" : "monitor",
      audio: ntAudioActive,
      viewersConnected: nativeCapture?.transportConnectedCount() ?? 0,
      iceServers: iceServerKinds(ntStunUrls),
      ...ntIce.totals(),
      ...extra,
    },
  };
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 3000);
  return fetch(`${ntBackendUrl}/rooms/${encodeURIComponent(ntRoomId)}/telemetry`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: abort.signal,
  })
    .then(() => undefined)
    .catch(() => undefined)
    .finally(() => clearTimeout(timeout));
}

// Paliativo do "conecta mas nenhum vídeo chega" (encoder aceita frame e não devolve nada — sessão
// NVENC/MFT travada, driver ruim). Escada, uma vez por transmissão, cada degrau só se o anterior
// não trouxe saída em NT_ENCODER_RECHECK_MS:
//   1. recria os encoders como estão (resolve sessão travada passageira)
//   2. recria pulando o NVENC (MFT de hardware da GPU, ou CPU)
//   3. recria só com encoder de CPU
const NT_ENCODER_RECHECK_MS = 5_000;
// Fração mínima dos frames esperados que o encoder tem que entregar pra contar como recuperado.
const NT_ENCODER_HEALTHY_RATIO = 0.3;
const NT_ENCODER_STEPS: { level: 0 | 1 | 2; reason: string; warning: string }[] = [
  { level: 0, reason: "encoder_restart", warning: "Um espectador conectou mas não está recebendo vídeo — reiniciando o encoder..." },
  { level: 1, reason: "encoder_fallback_mf", warning: "O encoder NVENC não respondeu — trocando pro encoder alternativo da placa de vídeo..." },
  { level: 2, reason: "encoder_fallback_cpu", warning: "O encoder da placa de vídeo não respondeu — usando o encoder por CPU (mais pesado)..." },
];
let ntEncoderRecoveryStep = 0;
let ntHealthInterval: ReturnType<typeof setInterval> | null = null;
const NT_HEALTH_INTERVAL_MS = 30_000;
let ntEncoderRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
// Aviso no LiveCard "espectador sem vídeo" ligado — some no 1º frame enviado com sucesso.
let ntViewerWarningShown = false;

function restartNativeEncoders(fallbackLevel: 0 | 1 | 2, win: BrowserWindow): boolean {
  if (!nativeCapture) return false;
  nativeCapture.setEncoderFallbackLevel(fallbackLevel);
  nativeCapture.destroyEncoder();
  nativeCapture.destroyEncoderLow();
  if (!nativeCapture.initEncoder(ntTargetFps, ntBitrateBps, ntActiveCodec)) return false;
  const newCodec = nativeCapture.getActiveCodec();
  nativeCapture.initEncoderLow(SIMULCAST_LOW_FPS, SIMULCAST_LOW_BITRATE_BPS, newCodec);
  restartCompatEncoders();
  win.webContents.send("native-transport:encoder", { ...encoderInfo(), codec: newCodec });
  if (newCodec !== ntActiveCodec) {
    // Encoder alternativo não tem o codec negociado (ex.: HEVC no NVENC → H.264 no MF) — os
    // espectadores não decodificariam: renegocia todo mundo no codec novo (sessão nova = offer
    // novo, o viewer recria a conexão sozinho), igual o fallback de codec por decode.
    console.warn(`[native-transport] encoder alternativo só tem ${newCodec.toUpperCase()} — renegociando ${ntViewerTiers.size} espectador(es).`);
    ntActiveCodec = newCodec;
    for (const viewerId of ntViewerTiers.keys()) nativeCapture.transportCloseSession(viewerId);
    ntViewerCompat.clear();
    for (const [viewerId, tier] of ntViewerTiers) {
      if (!createViewerSession(viewerId, tier)) ntViewerTiers.delete(viewerId);
    }
  }
  return true;
}

// Sobe um degrau da escada e agenda a checagem do próximo.
function stepEncoderRecovery(win: BrowserWindow): void {
  if (!ntActive || ntEncoderRecoveryStep >= NT_ENCODER_STEPS.length) return;
  // Degrau "pula o NVENC" não muda nada se já não é NVENC (AMD/Intel já estão no MFT) — vai direto pra CPU.
  if (NT_ENCODER_STEPS[ntEncoderRecoveryStep].level === 1 && nativeCapture?.isUsingSoftwareEncoder()) ntEncoderRecoveryStep++;
  const step = NT_ENCODER_STEPS[ntEncoderRecoveryStep++];
  ntViewerWarningShown = true;
  win.webContents.send("native-transport:viewer-warning", step.warning);
  const ok = restartNativeEncoders(step.level, win);
  console.warn(`[native-transport] encoder sem saída — ${step.reason} (ok=${ok}).`);
  void sendNativeTelemetry(step.reason, { ok, codecAfter: ntActiveCodec });
  const encodedAtStep = ntTelemetry.counters.encodedPackets;
  const acquiredAtStep = ntTelemetry.counters.framesAcquired;
  ntEncoderRecoveryTimer = setTimeout(() => {
    ntEncoderRecoveryTimer = null;
    if (!ntActive) return;
    // Saída CONTÍNUA, não "saiu algum pacote": o MFT da AMD travado solta 1 pacote depois de
    // recriado e para de novo — antes isso contava como recuperado e a escada nunca chegava na CPU.
    // Referência = frames capturados (tela parada não captura nada, então não dá pra julgar).
    const encoded = ntTelemetry.counters.encodedPackets - encodedAtStep;
    const acquired = ntTelemetry.counters.framesAcquired - acquiredAtStep;
    const expected = Math.min(acquired, ntTargetFps * (NT_ENCODER_RECHECK_MS / 1000));
    if (expected < 10 || encoded >= expected * NT_ENCODER_HEALTHY_RATIO) return;
    if (ntEncoderRecoveryStep < NT_ENCODER_STEPS.length) {
      stepEncoderRecovery(win);
    } else {
      win.webContents.send(
        "native-transport:viewer-warning",
        "Nenhum encoder de vídeo respondeu. Encerre e inicie a transmissão de novo; se repetir, reinicie o PC ou atualize o driver da placa de vídeo.",
      );
      void sendNativeTelemetry("encoder_recovery_failed");
    }
  }, NT_ENCODER_RECHECK_MS);
}

// Interações dos espectadores na tela do host (ping/desenho/reações) — escolhido no widget, vale
// pra sala atual e as próximas (renderer guarda e reenvia ao montar o widget).
type InteractionLevel = "off" | "low" | "normal";
let ntInteractions: InteractionLevel = "normal";

setPingOverlayCaptureExcluder((hwnd) => nativeCapture?.setExcludeFromCapture?.(hwnd) ?? -1);

ipcMain.handle("room:set-interactions", (_event, level: unknown) => {
  if (level !== "off" && level !== "low" && level !== "normal") return;
  ntInteractions = level;
  if (level === "off") destroyPingOverlay();
  if (ntWs?.readyState === WebSocket.OPEN) ntWs.send(JSON.stringify({ type: "social-config", interactions: level }));
});

// Onde desenhar os pings: a janela capturada (acompanha se mexer) ou o monitor capturado.
function capturedSourceRect(): { x: number; y: number; width: number; height: number } | null {
  if (!nativeCapture) return null;
  if (ntHwnd !== null) return nativeCapture.getWindowFrameBounds?.(ntHwnd) ?? null;
  if (ntMonitorIndex === null) return null;
  // Monitor não se mexe — enumera uma vez por índice (o overlay pergunta a cada 250ms).
  if (monitorRectCache?.index !== ntMonitorIndex) {
    const monitor = nativeCapture.listMonitors().find((m) => m.index === ntMonitorIndex);
    if (!monitor) return null;
    monitorRectCache = { index: monitor.index, rect: { x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height } };
  }
  return monitorRectCache.rect;
}
let monitorRectCache: { index: number; rect: { x: number; y: number; width: number; height: number } } | null = null;

function stopNativeTransport(): void {
  // Standby do clipe e transmissão são exclusivos — com o standby de pé não tem transmissão pra limpar.
  if (clipStandby.isActive) return;
  destroyPingOverlay();
  monitorRectCache = null;
  if (ntActive) void sendNativeTelemetry("end");
  // Worker do loop sai antes de destruir captura/encoders (as chamadas dela e as de baixo são
  // serializadas no addon — a que estiver em andamento termina, a próxima já vê tudo desligado).
  if (ntWorker) {
    // Espera a volta em andamento terminar ANTES de destruir captura/encoders logo abaixo.
    ntWorkerStopSync?.();
    ntWorkerStopSync = null;
    // terminate() espera a chamada nativa em andamento terminar — o quit aguarda essa promise
    // (ver before-quit), senão o processo desmonta o addon com a worker dentro dele (crash ao fechar).
    ntWorkerExit = ntWorker.terminate().then(() => undefined, () => undefined);
    ntWorker = null;
  }
  ntPreviewFrame = null;
  for (const timer of ntNoDataTimers.values()) clearTimeout(timer);
  ntNoDataTimers.clear();
  if (ntEncoderRecoveryTimer) clearTimeout(ntEncoderRecoveryTimer);
  ntEncoderRecoveryTimer = null;
  // Fallback forçado vale só pra transmissão em que aconteceu.
  nativeCapture?.setEncoderFallbackLevel(0);
  ntActive = false;
  ntViewerTiers.clear();
  ntAutoDemoted.clear();
  ntViewerCompat.clear();
  for (const timer of ntDisconnectTimers.values()) clearTimeout(timer);
  ntDisconnectTimers.clear();
  ntWs?.close();
  ntWs = null;
  if (ntHealthInterval) clearInterval(ntHealthInterval);
  ntHealthInterval = null;
  if (ntStatsInterval) clearInterval(ntStatsInterval);
  ntStatsInterval = null;
  clipRecorder.onStreamStop();
  nativeCapture?.transportCloseAllSessions();
  nativeCapture?.destroyEncoder();
  nativeCapture?.destroyEncoderLow();
  nativeCapture?.destroyEncoderTier("high-h264");
  nativeCapture?.destroyEncoderTier("low-h264");
  nativeCapture?.destroyAudioCapture();
  ntAudioActive = false;
  nativeCapture?.stop();
  ntRoomId = null;
  ntBackendUrl = null;
  // Transmissão acabou — o clipe sem transmissão (se ligado) volta a gravar.
  clipStandby.schedule(1500);
}

// WS pode ainda não estar "open" na hora — enfileira via `once("open", ...)` nesse caso raro em
// vez de perder a mensagem.
function sendWhenOpen(ws: WebSocket, payload: Record<string, unknown>): void {
  const json = JSON.stringify(payload);
  if (ws.readyState === WebSocket.OPEN) ws.send(json);
  else ws.once("open", () => ws.send(json));
}

// Cria a sessão TransportCore de UM espectador (viewerId) e manda o offer dele — chamado toda vez
// que o backend avisa `{type:"viewer-joined"}` (espectador novo entrando OU um já conectado antes
// que precisa negociar de novo com um host reconectado). Diferente do V1 (1 sessão global), isso
// nunca derruba os outros espectadores — cada um vive/morre independente.
function createViewerSession(viewerId: string, tier: "high" | "low" = "high"): boolean {
  if (!nativeCapture) return false;
  ntTelemetry.counters.sessionsCreated++;
  const codec = ntViewerCompat.has(viewerId) ? "h264" : ntActiveCodec;
  if (!nativeCapture.transportCreateSession(viewerId, ntStunUrls, codec, streamKeyFor(viewerId, tier))) return false;
  if (!nativeCapture.transportAddVideoChannel(viewerId)) return false;
  // Canal de áudio é OPCIONAL — só existe se a captura de áudio nativa foi inicializada com
  // sucesso (`ntAudioActive`). Falhar em adicionar não derruba a sessão (espectador continua
  // recebendo vídeo mudo, mesmo comportamento de antes do áudio nativo existir).
  if (ntAudioActive) nativeCapture.transportAddAudioChannel(viewerId);
  if (!nativeCapture.transportCreateOffer(viewerId)) return false;
  return true;
}

ipcMain.handle("native-transport:start", async (event, args: NativeTransportStartArgs): Promise<boolean> => {
  if (!nativeCapture) return false;
  const win = resolveWindow(event);
  if (!win) return false;

  await clipStandby.beforeTransportStart();
  stopNativeTransport();
  stopNativeCapture(); // caminho antigo (raw frame → LiveKit) e o nativo não rodam ao mesmo tempo — os dois disputam o mesmo CaptureCore singleton.

  const { roomId, backendUrl, hostSecret, monitorIndex, hwnd, targetFps, bitrateBps, stunUrls, showCursor, codec } = args;
  ntRoomId = roomId;
  ntBackendUrl = backendUrl;
  ntHostSecret = typeof hostSecret === "string" ? hostSecret : null;
  ntTelemetry = freshNativeTelemetry();
  ntIce = new IceTelemetry();
  ntEncoderRecoveryStep = 0;
  nativeCapture.setEncoderFallbackLevel(0);
  ntViewerWarningShown = false;
  ntTargetFps = targetFps;
  ntBitrateBps = bitrateBps;
  ntStunUrls = stunUrls;
  ntCodecFallbackDone = false;
  ntMonitorIndex = monitorIndex ?? null;
  ntHwnd = hwnd ?? null;
  resetAppGpuBoost();

  if (!startNativeCaptureSource(monitorIndex, hwnd)) {
    void sendNativeTelemetry("capture_start_failed");
    return false;
  }
  nativeCapture.setCursorEnabled(showCursor);
  if (!nativeCapture.initEncoder(targetFps, bitrateBps, codec ?? "h264")) {
    void sendNativeTelemetry("encoder_init_failed", { requestedCodec: codec ?? "h264" });
    nativeCapture.stop();
    return false;
  }
  // Codec REALMENTE ativo pode ter degradado do pedido (cascata de fallback dentro do addon) —
  // nunca assume que o pedido foi atendido, lê de volta.
  ntActiveCodec = nativeCapture.getActiveCodec();
  // Avisa o renderer se caiu pro fallback de software (NVENC indisponível) e/ou codec degradou —
  // bem mais pesado em CPU o primeiro, e o usuário pediu HEVC mas ganhou H.264 no segundo (ver
  // docs/NATIVE_CAPTURE.md Fase 3 "Fallback de encoder por software"/"HEVC").
  win.webContents.send("native-transport:encoder", encoderInfo());

  // Áudio nunca bloqueia a transmissão — se falhar (dispositivo indisponível, sem áudio nenhum
  // ativo no sistema, WASAPI ocupado por outro app em modo exclusivo, etc.), a transmissão
  // continua só com vídeo, mesmo comportamento de antes do áudio nativo existir.
  //
  // Compartilhamento de JANELA (`hwnd`) usa INCLUDE (só o áudio daquele app específico) — pedido
  // do usuário: isolar o som da janela em destaque, mais preciso que excluir o Discord (também já
  // resolve o caso Discord automaticamente, sem precisar de exclusão nenhuma nesse caminho).
  // Monitor inteiro continua no modo EXCLUDE (Discord), única opção que faz sentido quando a
  // transmissão é a tela toda.
  // Origem dos timestamps de vídeo E áudio da transmissão inteira (inclusive depois de troca de
  // fonte ao vivo) — ver o loop abaixo.
  ntStartUs = nativeCapture.nowUs();
  startNativeAudioForSource(hwnd);

  // Encoder do tier "low" (Sprint 27/simulcast, ver docs/NATIVE_CAPTURE.md Fase 4 "Simulcast") —
  // MESMO codec já resolvido pro "high" (nunca teve chance de degradar diferente, mesma
  // GPU/driver), perfil fixo bem mais baixo (`SIMULCAST_LOW_*`, valor espelhado de
  // `renderer/src/types/stream.ts` — main não pode importar de lá, tsconfig.node.json não inclui
  // `src/renderer`). Falha em silêncio (best-effort): sem tier "low", só o "high" funciona, não
  // vale derrubar a transmissão inteira por causa de um tier secundário.
  if (!nativeCapture.initEncoderLow(SIMULCAST_LOW_FPS, SIMULCAST_LOW_BITRATE_BPS, ntActiveCodec)) {
    console.warn("[native-transport] falha ao inicializar encoder do tier 'low' — simulcast fica só com 'high'.");
  }

  // Callbacks GLOBAIS de sinalização (1x, não por sessão) — `viewerId` vem sempre primeiro (ver
  // addon.cpp, `g_on*Tsfn`). Precisam existir ANTES de qualquer `transportCreateSession`.
  nativeCapture.transportOnStateChange((viewerId, state) => {
    win.webContents.send("native-transport:state", {
      viewerId,
      state,
      connectedCount: nativeCapture?.transportConnectedCount() ?? 0,
    });
    if (state === "connected" && !ntNoDataTimers.has(viewerId)) {
      ntTelemetry.counters.sessionsConnected++;
      // Conectou mas nenhum frame saiu com sucesso em NT_NO_DATA_REPORT_MS = host não está
      // produzindo/mandando vídeo (encoder/GPU travada, envio falhando) — o espectador vê "nenhum
      // vídeo chegou". Contador GLOBAL de envio (não por sessão — o addon não expõe por sessão),
      // suficiente pro caso que importa: ninguém recebendo nada.
      const sendOkAtConnect = ntTelemetry.counters.sendOk;
      const encodedAtConnect = ntTelemetry.counters.encodedPackets;
      ntNoDataTimers.set(
        viewerId,
        setTimeout(() => {
          if (!ntActive) return;
          if (ntTelemetry.counters.sendOk > sendOkAtConnect) return;
          const encodedSinceConnect = ntTelemetry.counters.encodedPackets - encodedAtConnect;
          void sendNativeTelemetry("viewer_no_data", { encodedSinceConnect });
          // Encoder sem saída nenhuma = problema do encoder → escada de recuperação (avisa o host
          // a cada degrau). Encoder produzindo mas envio falhando = rede/transporte — recriar
          // encoder não ajuda, só avisa.
          if (encodedSinceConnect === 0) {
            if (ntEncoderRecoveryStep === 0 && !ntEncoderRecoveryTimer) stepEncoderRecovery(win);
          } else {
            ntViewerWarningShown = true;
            win.webContents.send("native-transport:viewer-warning", "Um espectador conectou mas o vídeo não está chegando até ele (problema de rede entre vocês).");
          }
        }, NT_NO_DATA_REPORT_MS),
      );
    }
    if (state === "failed") {
      ntTelemetry.counters.sessionsFailed++;
      void sendNativeTelemetry("viewer_failed", ntIce.viewerSummary(viewerId));
    }
    if (state === "failed" || state === "closed") {
      const noDataTimer = ntNoDataTimers.get(viewerId);
      if (noDataTimer) clearTimeout(noDataTimer);
      ntNoDataTimers.delete(viewerId);
    }
    const pendingClose = ntDisconnectTimers.get(viewerId);
    if (pendingClose && state === "connected") {
      clearTimeout(pendingClose);
      ntDisconnectTimers.delete(viewerId);
    }
    if (state === "disconnected") {
      // "disconnected" é transitório (ICE perdeu checagens de consentimento — comum com o link
      // saturado, rede ruim do teste A2): antes a sessão era fechada NA HORA, e o espectador via
      // "A transmissão foi encerrada" em vez de se recuperar quando a fila escoasse. Agora espera
      // um tempo; se não voltar pra "connected", fecha.
      if (!pendingClose) {
        ntDisconnectTimers.set(
          viewerId,
          setTimeout(() => {
            ntDisconnectTimers.delete(viewerId);
            if (nativeCapture?.transportIsConnected(viewerId)) return;
            nativeCapture?.transportCloseSession(viewerId);
            forgetViewer(viewerId);
            win.webContents.send("native-transport:state", {
              viewerId,
              state: "closed",
              connectedCount: nativeCapture?.transportConnectedCount() ?? 0,
            });
          }, NT_DISCONNECT_GRACE_MS),
        );
      }
    }
    if (state === "failed" || state === "closed") {
      if (pendingClose) {
        clearTimeout(pendingClose);
        ntDisconnectTimers.delete(viewerId);
      }
      // Só derruba a sessão DESSE espectador — os outros continuam recebendo o stream. Se esse
      // mesmo espectador voltar (F5), o WS dele reconecta com um `viewerId` NOVO e o backend
      // manda `viewer-joined` de novo sozinho.
      nativeCapture?.transportCloseSession(viewerId);
      forgetViewer(viewerId);
    }
  });
  nativeCapture.transportOnLocalDescription((viewerId, sdp, type) => {
    if (ntWs) sendWhenOpen(ntWs, { type, viewerId, sdp, codec: ntViewerCompat.has(viewerId) ? "h264" : ntActiveCodec });
  });
  nativeCapture.transportOnLocalCandidate((viewerId, candidate, mid) => {
    ntIce.addLocal(viewerId, candidate);
    if (ntWs) sendWhenOpen(ntWs, { type: "ice", viewerId, candidate, mid });
  });

  // WS de sinalização — UMA conexão pra transmissão inteira, multiplexada por `viewerId` (ver
  // backend/src/services/nativeWsRelay.ts). Substitui o REST+polling antigo por completo.
  //
  // Resiliência (item pendente do CLAUDE.md §Infraestrutura — "reconexão de sinalização além do
  // que já existia") — antes, se essa conexão caísse (backend reiniciou, blip de rede), a
  // transmissão continuava "ativa" mas surda: `ntWs` ficava com um socket morto, nenhum espectador
  // NOVO conseguia entrar (sem `viewer-joined` chegando) e nenhum ICE candidate/SDP saía mais.
  // Espectadores JÁ conectados não eram afetados (o DataChannel de mídia é independente do WS,
  // continua recebendo bytes sem ele) — só a sinalização morria, silenciosamente. Agora reconecta
  // sozinho com backoff exponencial (1s→2s→4s→8s, teto 10s) enquanto a transmissão continuar ativa
  // (`ntActive`); o backend já sabia lidar com host reconectando (`registerHostSocket` substitui o
  // socket antigo e reenvia `viewer-joined` de cada espectador ainda conectado, ver
  // nativeWsRelay.ts) — só faltava o lado do host tentar de novo.
  const secretParam = ntHostSecret ? `&hostSecret=${encodeURIComponent(ntHostSecret)}` : "";
  const wsUrl = `${backendUrl.replace(/^http/, "ws")}/rooms/${roomId}/native/ws?role=host${secretParam}`;
  // `win` narrowado (não-nulo) pelo guard no topo do handler não atravessa pra dentro de uma
  // `function` nomeada aninhada (limitação de narrowing do TS, só funciona em closures inline) —
  // `activeWin` capta o valor já narrowado antes de declarar essas funções.
  const activeWin = win;
  let wsReconnectAttempt = 0;
  let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;

  function connectNativeWs(): void {
    const ws = new WebSocket(wsUrl);
    ntWs = ws;
    attachNativeWsHandlers(ws);
  }

  function scheduleNativeWsReconnect(): void {
    if (!ntActive || wsReconnectTimer) return; // transmissão encerrada de propósito, ou já tem retry agendado
    const delayMs = Math.min(10_000, 1000 * 2 ** wsReconnectAttempt);
    wsReconnectAttempt++;
    console.warn(`[native-transport] WS de sinalização caiu — reconectando em ${delayMs}ms.`);
    wsReconnectTimer = setTimeout(() => {
      wsReconnectTimer = null;
      if (ntActive) connectNativeWs();
    }, delayMs);
  }

  function attachNativeWsHandlers(ws: WebSocket): void {
    ws.on("open", () => {
      wsReconnectAttempt = 0; // conexão de verdade estabeleceu — reseta o backoff pra próxima queda
      ntTelemetry.counters.wsOpens++;
      ws.send(JSON.stringify({ type: "social-config", interactions: ntInteractions }));
    });
    ws.on("close", (code) => {
      // 4403 = backend recusou o segredo do host (ver routes/rooms.ts) — tentar de novo não resolve.
      if (code === 4403) {
        console.warn("[native-transport] backend recusou o segredo do host — sem reconexão.");
        return;
      }
      // 4410 = backend encerrou a sala (transmissão travada sem vídeo pros espectadores, ou
      // encerrada pelo painel) — reconectar cairia de novo; encerra e avisa.
      if (code === 4410) {
        if (!ntActive) return;
        console.warn("[native-transport] backend encerrou a sala (4410).");
        activeWin.webContents.send(
          "native-transport:error",
          "O servidor encerrou a transmissão porque os espectadores não estavam recebendo vídeo. Inicie de novo; se repetir, atualize o driver da placa de vídeo.",
        );
        activeWin.webContents.send("native-transport:ended");
        stopNativeTransport();
        return;
      }
      scheduleNativeWsReconnect();
    });
    attachNativeWsMessageAndErrorHandlers(ws);
  }

  function attachNativeWsMessageAndErrorHandlers(ws: WebSocket): void {
  ws.on("message", (data) => {
    if (!ntActive) return;
    let msg: {
      type?: string;
      viewerId?: string;
      sdp?: string;
      decoderOk?: boolean;
      candidate?: string;
      mid?: string;
      tier?: "high" | "low";
    };
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return; // mensagem malformada — ignora, próxima que chegar tenta de novo
    }
    // Camada social (backend nativeWsRelay.ts): quem assiste com apelido e reações — só repassa pra UI.
    if (msg.type === "social") {
      const social = msg as { event?: string; nick?: unknown; x?: unknown; y?: unknown; pts?: unknown };
      // Ping/desenho de espectador: overlay na tela do host (fora da captura), não vai pra UI.
      if ((social.event === "ping" || social.event === "draw") && typeof social.nick === "string") {
        if (ntInteractions === "off") return;
        const event =
          social.event === "ping"
            ? { kind: "ping" as const, nick: social.nick, x: Number(social.x), y: Number(social.y) }
            : { kind: "draw" as const, nick: social.nick, pts: social.pts as [number, number][] };
        void showPingEffect(event, capturedSourceRect);
        return;
      }
      activeWin.webContents.send("room:social", msg);
      return;
    }
    if (!msg.viewerId) return;

    if (msg.type === "viewer-joined") {
      // Todo espectador novo entra em "high" — troca depois manualmente (seletor de qualidade no
      // player, ver useNativeStream.ts) via "set-quality" abaixo. Ver docs/NATIVE_CAPTURE.md
      // Fase 4 "Simulcast".
      if (!createViewerSession(msg.viewerId, "high")) {
        console.error(`[native-transport] falha ao criar sessão pro espectador ${msg.viewerId}`);
        ntTelemetry.counters.sessionCreateFailures++;
        void sendNativeTelemetry("session_error");
      } else {
        ntViewerTiers.set(msg.viewerId, "high");
      }
    } else if (msg.type === "set-quality" && (msg.tier === "high" || msg.tier === "low")) {
      // Espectador trocou de qualidade manualmente (Sprint 27/simulcast) — não recria a conexão
      // WebRTC, só religa qual encoder essa sessão passa a receber (força keyframe sozinho, ver
      // TransportSetViewerTier em addon.cpp).
      nativeCapture?.transportSetViewerTier(msg.viewerId, streamKeyFor(msg.viewerId, msg.tier));
      if (ntViewerTiers.has(msg.viewerId)) ntViewerTiers.set(msg.viewerId, msg.tier);
      ntAutoDemoted.delete(msg.viewerId);
    } else if (msg.type === "viewer-left") {
      nativeCapture?.transportCloseSession(msg.viewerId);
      forgetViewer(msg.viewerId);
      // O "closed" da sessão fechada aqui não chega mais no `transportOnStateChange` (eventos de
      // sessão que já saiu do mapa são descartados no addon — ver `ViewerSession::generation`), então
      // o contador de espectadores do LiveCard é atualizado aqui direto.
      activeWin.webContents.send("native-transport:state", {
        viewerId: msg.viewerId,
        state: "closed",
        connectedCount: nativeCapture?.transportConnectedCount() ?? 0,
      });
    } else if (msg.type === "answer" && msg.sdp) {
      // Viewer checou `VideoDecoder.isConfigSupported()` ANTES de responder e reportou que não
      // consegue decodificar HEVC (Chrome só decodifica com suporte de hardware do dispositivo,
      // nem sempre presente — ver docs/NATIVE_CAPTURE.md Fase 3 "HEVC"). O encoder é
      // COMPARTILHADO entre todos os espectadores (1 encode só, fan-out pra N sessões) — só dá
      // pra derrubar pra H.264 globalmente se ainda não tiver NINGUÉM conectado de verdade em
      // HEVC (senão quebraria quem já tá funcionando). Se já tiver, esse espectador específico
      // fica sem vídeo — limitação conhecida do encoder único (SVC/encode duplo resolveria, fora
      // de escopo agora).
      // D1: 1º tenta o encoder H.264 PARALELO só pra esse espectador — quem já assiste no codec
      // principal não reconecta. Só se não der (sem sessão NVENC sobrando, etc.) cai pro caminho
      // antigo abaixo (transmissão inteira em H.264).
      if (ntActiveCodec !== "h264" && msg.decoderOk === false && !ntViewerCompat.has(msg.viewerId) && ensureCompatEncoders()) {
        const tier = ntViewerTiers.get(msg.viewerId) ?? "high";
        console.warn(`[native-transport] viewer ${msg.viewerId} não decodifica ${ntActiveCodec.toUpperCase()} — indo pro stream H.264 paralelo.`);
        nativeCapture?.transportCloseSession(msg.viewerId);
        ntViewerCompat.add(msg.viewerId);
        if (!createViewerSession(msg.viewerId, tier)) forgetViewer(msg.viewerId);
        return;
      }
      if (ntActiveCodec !== "h264" && msg.decoderOk === false && !ntCodecFallbackDone) {
        // Espectador não decodifica o codec da transmissão (HEVC/AV1 dependem do hardware/navegador
        // dele) → a transmissão INTEIRA cai pra H.264, que todo navegador decodifica. Antes isso só
        // acontecia se ninguém estivesse conectado ainda; com alguém já assistindo, o espectador
        // novo ficava em "conectando..." pra sempre. Agora os encoders reiniciam em H.264 e todo
        // espectador renegocia (sessão nova = offer novo — o viewer recria a conexão sozinho a
        // cada offer, ver useNativeStream.ts): quem já assistia sofre uma reconexão de ~1s, em
        // troca de ninguém ficar de fora. Uma vez só por transmissão.
        ntCodecFallbackDone = true;
        console.warn(
          `[native-transport] viewer ${msg.viewerId} não decodifica ${ntActiveCodec.toUpperCase()} — transmissão inteira caindo pra H.264 (${ntViewerTiers.size} espectador(es) renegociando).`,
        );
        for (const viewerId of ntViewerTiers.keys()) nativeCapture?.transportCloseSession(viewerId);
        ntViewerCompat.clear();
        releaseCompatEncodersIfUnused();
        nativeCapture?.destroyEncoder();
        nativeCapture?.initEncoder(ntTargetFps, ntBitrateBps, "h264");
        ntActiveCodec = nativeCapture?.getActiveCodec() ?? "h264";
        // Tier "low" também — continuava no codec antigo, e quem trocasse pra qualidade baixa
        // receberia bitstream HEVC/AV1.
        nativeCapture?.destroyEncoderLow();
        nativeCapture?.initEncoderLow(SIMULCAST_LOW_FPS, SIMULCAST_LOW_BITRATE_BPS, ntActiveCodec);
        activeWin.webContents.send("native-transport:encoder", encoderInfo());
        for (const [viewerId, tier] of ntViewerTiers) {
          if (!createViewerSession(viewerId, tier)) ntViewerTiers.delete(viewerId);
        }
        return;
      }
      nativeCapture?.transportSetRemoteDescription(msg.viewerId, msg.sdp, "answer");
    } else if (msg.type === "ice" && msg.candidate) {
      ntIce.addRemote(msg.viewerId, msg.candidate);
      nativeCapture?.transportAddRemoteCandidate(msg.viewerId, msg.candidate, msg.mid ?? "0");
    }
  });

  ws.on("error", (err) => {
    console.error("[native-transport] erro no WebSocket de sinalização:", err);
  });
  }

  // Heartbeat de saúde pro backend (backend/src/services/roomHealth.ts): quanto foi capturado,
  // codificado e entregue desde o último. Encoder sem saída nenhuma com a tela mudando e
  // espectador conectado por ~90s = sala travada, o backend encerra (código 4410 abaixo).
  let healthLast = { acquired: 0, encoded: 0, sendOk: 0 };
  ntHealthInterval = setInterval(() => {
    const c = ntTelemetry.counters;
    const report = {
      type: "host-health",
      acquired: c.framesAcquired - healthLast.acquired,
      encoded: c.encodedPackets - healthLast.encoded,
      sendOk: c.sendOk - healthLast.sendOk,
      viewers: nativeCapture?.transportConnectedCount() ?? 0,
    };
    healthLast = { acquired: c.framesAcquired, encoded: c.encodedPackets, sendOk: c.sendOk };
    if (ntWs?.readyState === WebSocket.OPEN) ntWs.send(JSON.stringify(report));
  }, NT_HEALTH_INTERVAL_MS);
  connectNativeWs();
  ntActive = true;
  // Tier "clip" + mixagem do clipe (initClipAudio/pollClipAudioPackets...) — ver ClipAddon em
  // clipRecorder.ts. Adiado 1s: criar encoder + ativar as fontes de áudio bloqueia a thread por
  // dezenas de ms, e no início isso atrasaria o primeiro frame pros espectadores.
  const clipAddon = nativeCapture as unknown as ClipAddon;
  setTimeout(() => {
    if (ntActive) clipRecorder.onStreamStart(clipAddon, targetFps, bitrateBps);
  }, 1000);

  // Loop em JS (setImmediate reagendado a cada volta) em vez de StreamWorker (thread nativa) —
  // ver docs/NATIVE_CAPTURE.md: a thread nativa não eliminou um stutter residual sob movimento
  // contínuo de tela mesmo depois de vários fixes (pacing, VBV, prioridade MMCSS, timestamp de
  // relógio real) — revertido temporariamente enquanto a causa raiz (provável contenção com
  // threads internas do libdatachannel) não é investigada mais a fundo. Mantém os fixes que JÁ
  // se mostraram corretos independente do loop: pacing 8x, VBV, NonBlockingCall no PLI/state.
  const baseTimeoutMs = Math.max(1, Math.round(1000 / Math.max(1, targetFps)));
  // Captura de JANELA (WGC) depende do jogo/app apresentar dentro da janela de espera — um jitter
  // de scheduler de só alguns ms bem na borda do intervalo (16.67ms pra 60fps) já basta pra
  // `cv.wait_for` estourar o timeout achando que não teve frame novo, mesmo o jogo tendo
  // apresentado normal um instante depois (tentativa de melhorar o item 5 do docs/TASKS.md — FPS
  // travado em ~55 num caminho que deveria bater 60). Monitor/DXGI não precisa dessa folga:
  // `AcquireNextFrame` é servido pelo driver/compositor com timing bem mais preciso que uma espera
  // em condvar cruzando pra thread JS. A folga só afeta quanto tempo uma chamada ESPERA no pior
  // caso (sem frame nenhum) — quando o frame chega on-time, o `notify_one` acorda na hora, não
  // atrasa nada.
  const timeoutMs = ntHwnd !== null ? Math.round(baseTimeoutMs * 1.5) : baseTimeoutMs;
  // Origem dos timestamps de vídeo E áudio — relógio QPC do addon (ver QpcClock.h), o mesmo em
  // que o WASAPI carimba as amostras capturadas. Antes era `Date.now()` no instante do ENVIO pros
  // dois — dessincronia embutida (ver comentário em `nowUs` no addon.cpp).
  const startUs = ntStartUs;
  // Âncora relógio de mídia ↔ relógio de parede — permite medir latência ponta a ponta de fora
  // (ex.: espectador na mesma máquina: `wallMs + timestamp/1000` = instante real da captura).
  console.log(`[native-transport] relógio de mídia: startUs=${startUs} wallMs=${Date.now()}`);

  let dbgAcquired = 0;
  let dbgTimeouts = 0;
  let dbgEncodedPackets = 0;
  let dbgEncodedEmptyCalls = 0;
  let dbgSendOk = 0;
  let dbgSendFail = 0;
  let dbgBytes = 0;
  let dbgLastLog = Date.now();
  // Tarefa B2: tela cheia EXCLUSIVA não é capturável (DXGI/WGC não recebem frame) — sem frame novo
  // há um tempo + app em tela cheia exclusiva = avisa o host em vez de deixar a tela congelada sem
  // explicação. Captura por hook no jogo (como OBS/Discord) foi descartada: risco de anti-cheat.
  const FULLSCREEN_STALL_MS = 3000;
  let lastFrameAt = Date.now();
  let fullscreenWarningShown = false;

  // Controle de congestionamento (AIMD) — sem RTP/REMB nesse caminho (vídeo vai por DataChannel,
  // não media track), o sinal disponível é o `bufferedAmount()` do canal SCTP: cresce quando a
  // rede não escoa os frames na velocidade que o encoder produz. Sprint 27/simulcast: CADA TIER
  // tem seu próprio AIMD independente agora (`AimdState` por tier — antes era 1 estado global,
  // fazia sentido só com 1 encoder compartilhado). `ceilingBps` de cada tier é o TETO — nunca sobe
  // além do que foi pedido, só desce sob congestionamento e recupera até o teto quando a rede
  // folga de novo. `transportMaxBufferedAmount(tier)` já filtra só as sessões DAQUELE tier.
  interface AimdState {
    currentBitrateBps: number;
    lowStreak: number;
    highStreak: number;
    // Degraus de subida seguidos sem congestionamento no meio (D3) — cada degrau maior que o anterior.
    recoverSteps: number;
  }
  const CONGESTION_MIN_BITRATE_BPS = 500_000;
  const CONGESTION_DECREASE_FACTOR = 0.7;
  // Exige 2 ticks ALTOS seguidos (não 1 só) antes de baixar — um pico isolado de bufferedAmount
  // (rajada normal de encode, não congestionamento de verdade) não deve disparar queda de bitrate
  // + keyframe à toa. Ver bug real corrigido: mesmo em loopback local sem congestionamento
  // nenhum, 1 tick alto isolado já disparava reação.
  const CONGESTION_HIGH_STREAK_REQUIRED = 2;
  // Exige alguns ticks seguidos de buffer baixo (não só 1) antes de subir — evita ficar
  // oscilando bitrate pra cima e pra baixo repetidamente com jitter momentâneo.
  const CONGESTION_LOW_STREAK_REQUIRED = 5;

  const ntAimdHigh: AimdState = { currentBitrateBps: bitrateBps, lowStreak: 0, highStreak: 0, recoverSteps: 0 };
  const ntAimdLow: AimdState = { currentBitrateBps: SIMULCAST_LOW_BITRATE_BPS, lowStreak: 0, highStreak: 0, recoverSteps: 0 };
  // AIMD próprio dos encoders H.264 paralelos (D1) — sessões e encoder independentes.
  const ntAimdCompatHigh: AimdState = { currentBitrateBps: bitrateBps, lowStreak: 0, highStreak: 0, recoverSteps: 0 };
  const ntAimdCompatLow: AimdState = { currentBitrateBps: SIMULCAST_LOW_BITRATE_BPS, lowStreak: 0, highStreak: 0, recoverSteps: 0 };

  // `fps` aqui é o fps de PACING do tier (targetFps pro high, SIMULCAST_LOW_FPS pro low) — usado
  // só pra calcular o watermark (~3 frames de orçamento, igual o VBV do EncoderCore).
  // Fila acima do RTT mínimo (ms, medida por ack do espectador — ver TransportCore.h "Controle de
  // latência") a partir da qual o tier já é tratado como congestionado — bem antes do limite de
  // descarte de frame do TransportCore (150ms), pra o bitrate cair antes de precisar descartar.
  const CONGESTION_QUEUE_DELAY_MS = 60;

  // `fps` aqui é o fps de PACING do tier (targetFps pro high, SIMULCAST_LOW_FPS pro low) — usado
  // só pra calcular o watermark (~3 frames de orçamento, igual o VBV do EncoderCore) do sinal
  // antigo (`bufferedAmount`), que continua valendo pra espectador sem ack.
  // Streak de congestionamento POR ESPECTADOR do tier "high" — base do rebaixamento automático.
  const viewerHighStreak = new Map<string, number>();
  // Rebaixamento só depois de congestionamento SUSTENTADO (ticks de 1s). Antes bastava 1 frame
  // descartado — bug real: notebook fraco (CPU 1.6GHz + Intel integrada) assistindo junto com um
  // PC forte era rebaixado pro "low" (15fps/800kbps) e ficava lá pra sempre; sozinho ele rodava
  // 60fps. O ack sai da main thread do viewer, então CPU ocupada atrasa o ack e parece fila de rede.
  const DEMOTE_STREAK_REQUIRED = 5;
  // Volta automática pro "high": ticks limpos seguidos no "low" antes de tentar de novo. Dobra a
  // cada rebaixamento repetido do mesmo espectador (rede/CPU que realmente não aguenta não fica
  // oscilando), até o teto.
  const PROMOTE_CLEAN_TICKS_INITIAL = 15;
  const PROMOTE_CLEAN_TICKS_MAX = 240;
  const viewerPromoteState = new Map<string, { cleanTicks: number; requiredTicks: number }>();

  function isViewerCongested(v: NativeViewerStats, highWatermarkBytes: number): boolean {
    return v.droppedFrames > 0 || v.queueDelayMs > CONGESTION_QUEUE_DELAY_MS || v.bufferedAmount > highWatermarkBytes;
  }

  // Bug reportado no teste A2: 1 espectador com rede ruim derrubava a qualidade de TODOS — o AIMD
  // do tier olhava o PIOR espectador (encoder é compartilhado). Agora, se só PARTE dos espectadores
  // do "high" está congestionada (os outros escoam bem = o problema é a rede DELES, não a do
  // host), esses são rebaixados pro "low" (simulcast já existente) e saem da conta do AIMD do
  // "high". Se todos congestionam (ou só tem 1), é a rede do host/encoder: AIMD normal.
  function demoteCongestedHighViewers(viewers: NativeViewerStats[], highWatermarkBytes: number): Set<string> {
    const demoted = new Set<string>();
    // Os dois streams "high" (codec principal e H.264 paralelo) contam juntos: a pergunta é se a
    // rede do HOST aguenta, e ela é a mesma pros dois.
    const high = viewers.filter((v) => v.tier === "high" || v.tier === "high-h264");
    const congested = high.filter((v) => isViewerCongested(v, highWatermarkBytes));
    for (const v of high) if (!congested.includes(v)) viewerHighStreak.delete(v.viewerId);
    if (high.length < 2 || congested.length === high.length) return demoted;
    for (const v of congested) {
      const streak = (viewerHighStreak.get(v.viewerId) ?? 0) + 1;
      viewerHighStreak.set(v.viewerId, streak);
      if (streak < DEMOTE_STREAK_REQUIRED) continue;
      viewerHighStreak.delete(v.viewerId);
      if (!nativeCapture?.transportSetViewerTier(v.viewerId, streamKeyFor(v.viewerId, "low"))) continue;
      ntViewerTiers.set(v.viewerId, "low");
      ntAutoDemoted.add(v.viewerId);
      const prev = viewerPromoteState.get(v.viewerId);
      viewerPromoteState.set(v.viewerId, {
        cleanTicks: 0,
        requiredTicks: prev ? Math.min(PROMOTE_CLEAN_TICKS_MAX, prev.requiredTicks * 2) : PROMOTE_CLEAN_TICKS_INITIAL,
      });
      demoted.add(v.viewerId);
      // Espectador atualiza o seletor de qualidade dele (ver useNativeStream.ts "quality-changed").
      if (ntWs) sendWhenOpen(ntWs, { type: "quality-changed", viewerId: v.viewerId, tier: "low", auto: true });
      console.warn(
        `[native-transport] espectador ${v.viewerId} congestionado (fila=${v.queueDelayMs.toFixed(0)}ms descartados=${v.droppedFrames}) com os demais OK — rebaixado pro tier 'low'.`,
      );
    }
    return demoted;
  }

  // Devolve pro "high" quem foi rebaixado AUTOMATICAMENTE e ficou limpo no "low" tempo suficiente
  // (escolha manual tira de `ntAutoDemoted`, então nunca é desfeita aqui).
  function promoteRecoveredViewers(viewers: NativeViewerStats[]): void {
    const lowWatermarkBytes = (SIMULCAST_LOW_BITRATE_BPS / 8 / SIMULCAST_LOW_FPS) * 3;
    for (const v of viewers) {
      if ((v.tier !== "low" && v.tier !== "low-h264") || !ntAutoDemoted.has(v.viewerId)) continue;
      const st = viewerPromoteState.get(v.viewerId);
      if (!st) continue;
      st.cleanTicks = isViewerCongested(v, lowWatermarkBytes) ? 0 : st.cleanTicks + 1;
      if (st.cleanTicks < st.requiredTicks) continue;
      st.cleanTicks = 0;
      if (!nativeCapture?.transportSetViewerTier(v.viewerId, streamKeyFor(v.viewerId, "high"))) continue;
      ntViewerTiers.set(v.viewerId, "high");
      ntAutoDemoted.delete(v.viewerId);
      viewerHighStreak.delete(v.viewerId);
      if (ntWs) sendWhenOpen(ntWs, { type: "quality-changed", viewerId: v.viewerId, tier: "high", auto: true });
      console.log(`[native-transport] espectador ${v.viewerId} estável no 'low' — voltando pro 'high' (próximo rebaixamento espera ${Math.min(PROMOTE_CLEAN_TICKS_MAX, st.requiredTicks * 2)}s).`);
    }
  }

  function tickAimd(state: AimdState, tier: NativeStreamKey, ceilingBps: number, fps: number, viewers: NativeViewerStats[]): number {
    if (!nativeCapture) return 0;
    const tierViewers = viewers.filter((v) => v.tier === tier);
    const stats = {
      maxQueueDelayMs: Math.max(0, ...tierViewers.map((v) => v.queueDelayMs)),
      droppedFrames: tierViewers.reduce((sum, v) => sum + v.droppedFrames, 0),
      maxBufferedAmount: Math.max(0, ...tierViewers.map((v) => v.bufferedAmount)),
    };
    const highWatermarkBytes = (state.currentBitrateBps / 8 / Math.max(1, fps)) * 3;
    // Frame descartado por congestionamento = sinal mais forte possível: a fila já passou do
    // limite, reduz na hora em vez de esperar o 2º tick seguido.
    const dropped = stats.droppedFrames > 0;
    const isHigh = dropped || stats.maxQueueDelayMs > CONGESTION_QUEUE_DELAY_MS || stats.maxBufferedAmount > highWatermarkBytes;
    state.highStreak = isHigh ? state.highStreak + 1 : 0;

    if (isHigh) {
      state.lowStreak = 0;
      state.recoverSteps = 0;
      if (dropped || state.highStreak >= CONGESTION_HIGH_STREAK_REQUIRED) {
        const next = Math.max(CONGESTION_MIN_BITRATE_BPS, Math.round(state.currentBitrateBps * CONGESTION_DECREASE_FACTOR));
        if (next < state.currentBitrateBps) {
          state.currentBitrateBps = next;
          // `false` — forçar keyframe (bem maior que delta frame) exatamente quando já tá
          // represado piora em vez de ajudar (bug real corrigido — ver docs/NATIVE_CAPTURE.md
          // Fase 4 "Congestion control").
          nativeCapture.setEncoderBitrate(state.currentBitrateBps, false, tier);
          console.warn(
            `[native-transport:${tier}] congestionamento (fila=${stats.maxQueueDelayMs.toFixed(0)}ms buffer=${stats.maxBufferedAmount}B descartados=${stats.droppedFrames}) — bitrate reduzido pra ${state.currentBitrateBps}bps.`,
          );
        }
      }
    } else if (state.currentBitrateBps < ceilingBps) {
      state.lowStreak++;
      // D3: 1º degrau espera 5 ticks limpos e sobe 10% do teto; enquanto continuar limpo, os
      // próximos esperam só 2 ticks e sobem 10%/20%/30%/40% (antes: +10%/5s fixo, ~45s até o teto;
      // agora ~15s). Qualquer congestionamento zera `recoverSteps` e volta pro passo cauteloso.
      const required = state.recoverSteps === 0 ? CONGESTION_LOW_STREAK_REQUIRED : 2;
      if (state.lowStreak >= required) {
        state.lowStreak = 0;
        state.recoverSteps++;
        const step = Math.round(ceilingBps * 0.1 * Math.min(4, state.recoverSteps));
        state.currentBitrateBps = Math.min(ceilingBps, state.currentBitrateBps + step);
        // `false` também na subida — com GOP infinito (EncoderCore.cpp) não tem IDR periódico, e
        // um IDR a cada passo de recuperação reintroduziria o pico de bytes/queda de qualidade que
        // o GOP infinito tirou. NVENC aplica bitrate novo sem IDR.
        nativeCapture.setEncoderBitrate(state.currentBitrateBps, false, tier);
        console.log(`[native-transport:${tier}] rede recuperada — bitrate subindo pra ${state.currentBitrateBps}bps.`);
      }
    }
    return stats.droppedFrames;
  }

  // Dump do bitstream cru do tier "high" (mesmos bytes que vão pro DataChannel), pra validar com
  // ffprobe/ffplay fora do WebCodecs. Só com `OCS_DUMP_BITSTREAM=1` — antes gravava SEMPRE, em
  // produção também: escrita em disco a cada frame no mesmo loop da captura (+ arquivo crescendo
  // sem limite no %TEMP%, ~8MB/s a 60fps alta), sem ninguém nunca ler.
  let dumpPath: string | null = null;
  if (process.env.OCS_DUMP_BITSTREAM === "1") {
    dumpPath = join(app.getPath("temp"), "native-transport-debug.h264");
    console.log(`[native-transport] gravando bitstream de debug em: ${dumpPath}`);
  }

  // Tentativas de recriar o pipeline após TDR — o driver leva ~2s pra voltar, e a 1ª
  // tentativa costuma falhar (device novo também nasce removido enquanto o reset não termina).
  const DEVICE_RECOVERY_MAX_ATTEMPTS = 10;
  const DEVICE_RECOVERY_RETRY_MS = 1000;

  const testDeviceLostS = Number(process.env.OCS_TEST_DEVICE_LOST_S ?? "");
  // Teste da falha "conecta mas nenhum vídeo chega" (encoder/GPU travada no host): `OCS_TEST_NO_VIDEO=1`
  // captura normal mas não codifica nem manda nada — valida o relatório `viewer_no_data` e a
  // mensagem do espectador sem precisar de uma GPU quebrada. `=nvenc` trava só o NVENC (encoder
  // alternativo funciona) — valida a escada de recuperação (`stepEncoderRecovery`).
  const testNoVideoMode = process.env.OCS_TEST_NO_VIDEO;
  function recoverFromDeviceLost(attempt: number): void {
    if (!ntActive || !nativeCapture) return;
    const ok =
      nativeCapture.resetCaptureDevice() &&
      startNativeCaptureSource(ntMonitorIndex ?? undefined, ntHwnd ?? undefined) &&
      nativeCapture.initEncoder(targetFps, ntAimdHigh.currentBitrateBps, ntActiveCodec) &&
      // Espectadores já negociaram esse codec — se o encoder novo cair pra outro (ex.: NVENC não
      // voltou e o fallback não tem HEVC), eles não decodificariam: conta como falha.
      nativeCapture.getActiveCodec() === ntActiveCodec;
    if (!ok) {
      if (attempt < DEVICE_RECOVERY_MAX_ATTEMPTS) {
        console.warn(`[native-transport] recuperação do device falhou (tentativa ${attempt}/${DEVICE_RECOVERY_MAX_ATTEMPTS}) — tentando de novo.`);
        setTimeout(() => recoverFromDeviceLost(attempt + 1), DEVICE_RECOVERY_RETRY_MS);
        return;
      }
      console.error("[native-transport] não deu pra recuperar o device D3D11 — encerrando a transmissão nativa.");
      void sendNativeTelemetry("device_lost_fatal");
      nativeCapture.destroyEncoder();
      activeWin.webContents.send("native-transport:capture-warning", null);
      activeWin.webContents.send("native-transport:error", "A GPU reiniciou (sobrecarga) e a transmissão precisou parar. Tenta de novo.");
      activeWin.webContents.send("native-transport:ended");
      stopNativeTransport();
      return;
    }
    if (!nativeCapture.initEncoderLow(SIMULCAST_LOW_FPS, ntAimdLow.currentBitrateBps, ntActiveCodec)) {
      console.warn("[native-transport] falha ao recriar encoder do tier 'low' após TDR — simulcast fica só com 'high'.");
    }
    restartCompatEncoders();
    resetAppGpuBoost();
    console.log(`[native-transport] device recuperado após TDR (tentativa ${attempt}) — transmissão continua.`);
    activeWin.webContents.send("native-transport:capture-warning", null);
    lastFrameAt = Date.now();
    ntWorker?.postMessage("resume");
  }

  // Loop quente numa worker_thread (ver transportWorker.ts) — aqui só o controle.
  const handle = startTransportWorker({
    addonPath: NATIVE_ADDON_PATH,
    timeoutMs,
    startUs,
    monitorIndex: ntHwnd === null ? ntMonitorIndex : null,
    testNoVideoMode: testNoVideoMode ?? null,
    testDeviceLostAtMs: testDeviceLostS > 0 ? Date.now() + testDeviceLostS * 1000 : null,
    dumpPath,
    previewIntervalMs: PREVIEW_INTERVAL_MS,
    previewMaxWidth: PREVIEW_MAX_WIDTH,
  });
  const worker = handle.worker;
  ntWorker = worker;
  ntWorkerStopSync = handle.stopSync;
  worker.on("error", (err) => {
    console.error("[native-transport] worker do loop falhou:", err);
    if (worker !== ntWorker || !ntActive) return;
    void sendNativeTelemetry("worker_error");
    activeWin.webContents.send("native-transport:error", "O loop de captura parou inesperadamente. Inicie a transmissão de novo.");
    activeWin.webContents.send("native-transport:ended");
    stopNativeTransport();
  });
  worker.on("message", (msg: TransportWorkerMsg) => {
    if (worker !== ntWorker || !ntActive || !nativeCapture) return;
    if (msg.type === "clip") {
      clipRecorder.onEncodedPackets(msg.packets.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)), msg.ptsUs);
      return;
    }
    if (msg.type === "preview") {
      ntPreviewFrame = { width: msg.width, height: msg.height, data: msg.data };
      return;
    }
    if (msg.type === "event") {
      if (msg.event === "deviceLost") {
        // Device D3D11 morreu (TDR do driver — comum sob contenção pesada de GPU, jogo 3D +
        // captura+NVENC disputando). Nada mais pode tocar no device morto (a worker já pausou).
        // Tarefa D2: recria device → captura → encoders sem fechar as sessões dos espectadores
        // (só o vídeo congela uns segundos).
        console.error("[native-transport] device D3D11 perdido (TDR) — recriando captura e encoders.");
        ntTelemetry.counters.deviceLost++;
        activeWin.webContents.send("native-transport:capture-warning", "A GPU reiniciou (sobrecarga) — reconectando a captura...");
        recoverFromDeviceLost(1);
      } else if (msg.event === "windowClosed") {
        // Janela fechada pelo usuário (ou processo dono morreu) — diferente do accessLost do DXGI,
        // não tem "recuperar sozinho" possível (a janela escolhida não existe mais).
        console.log("[native-transport] janela capturada foi fechada — encerrando a transmissão nativa.");
        activeWin.webContents.send("native-transport:error", "A janela compartilhada foi fechada. A transmissão precisou parar.");
        activeWin.webContents.send("native-transport:ended");
        stopNativeTransport();
      } else if (msg.event === "accessLostFatal") {
        activeWin.webContents.send("native-transport:ended");
        stopNativeTransport();
      } else if (msg.event === "resized") {
        // Janela (WGC) redimensionou — bug real reportado pelo usuário: sem reiniciar o(s)
        // encoder(es), o NVENC continuava recebendo textura do tamanho ANTIGO (CopyResource entre
        // tamanhos diferentes) e a transmissão travava num frame congelado. NVENC não aceita mudar
        // resolução numa sessão já ativa — só dá pra destruir e criar de novo. As sessões
        // `TransportCore` já conectadas continuam (não dependem do encoder, só recebem bytes) — o
        // primeiro frame do encoder novo já sai como keyframe sozinho (sessão nova do zero).
      console.log(`[native-transport] janela redimensionou pra ${msg.width}×${msg.height} — reiniciando encoder(es).`);
      nativeCapture.destroyEncoder();
      nativeCapture.destroyEncoderLow();
      if (!nativeCapture.initEncoder(targetFps, bitrateBps, ntActiveCodec)) {
        console.error("[native-transport] falha ao reiniciar encoder após resize — encerrando a transmissão nativa.");
        void sendNativeTelemetry("encoder_resize_failed");
        activeWin.webContents.send("native-transport:error", "A janela mudou de tamanho e o encoder não conseguiu reiniciar. A transmissão precisou parar.");
        activeWin.webContents.send("native-transport:ended");
        stopNativeTransport();
        return;
      }
      if (!nativeCapture.initEncoderLow(SIMULCAST_LOW_FPS, SIMULCAST_LOW_BITRATE_BPS, ntActiveCodec)) {
        console.warn("[native-transport] falha ao reiniciar encoder do tier 'low' após resize — simulcast fica só com 'high'.");
      }
      restartCompatEncoders();
        clipRecorder.onEncodersRestarted();
        worker.postMessage("resume");
      }
      return;
    }
    // Estatísticas 1x/s da worker.
    const c = ntTelemetry.counters;
    c.framesAcquired += msg.acquired;
    c.acquireTimeouts += msg.timeouts;
    c.encodedPackets += msg.encodedPackets;
    c.emptyEncodeCalls += msg.emptyEncodeCalls;
    c.bytesEncoded += msg.bytes;
    c.sendOk += msg.sendOk + msg.sendOkOther;
    c.sendFail += msg.sendFail;
    dbgAcquired = msg.acquired;
    dbgTimeouts = msg.timeouts;
    dbgEncodedPackets = msg.encodedPackets;
    dbgEncodedEmptyCalls = msg.emptyEncodeCalls;
    dbgSendOk = msg.sendOk;
    dbgSendFail = msg.sendFail;
    dbgBytes = msg.bytes;
    if (msg.acquired > 0) {
      lastFrameAt = msg.lastFrameAt;
      if (fullscreenWarningShown) {
        fullscreenWarningShown = false;
        activeWin.webContents.send("native-transport:capture-warning", null);
      }
    }
    if (msg.sendOk > 0 && ntViewerWarningShown) {
      ntViewerWarningShown = false;
      activeWin.webContents.send("native-transport:viewer-warning", null);
    }
    const now = Date.now();
    if (!fullscreenWarningShown && now - lastFrameAt > FULLSCREEN_STALL_MS && nativeCapture.isExclusiveFullscreenActive()) {
      fullscreenWarningShown = true;
      activeWin.webContents.send(
        "native-transport:capture-warning",
        "Um app está em tela cheia exclusiva e não pode ser capturado. Coloque o jogo em \"janela sem bordas\" (tela cheia em janela).",
      );
    }
    // AIMD: decréscimo multiplicativo rápido sob congestionamento, recuperação aditiva lenta —
    // mesmo espírito de TCP/qualquer congestion control clássico. Cada tier roda o SEU (Sprint
    // 27/simulcast) — `tickAimd` lê os sinais do tier certo por dentro.
    const viewerStats = nativeCapture.transportGetViewerStats();
    const demoted = demoteCongestedHighViewers(viewerStats, (ntAimdHigh.currentBitrateBps / 8 / Math.max(1, targetFps)) * 3);
    // Recém-rebaixados não contam no AIMD de nenhum tier nessa volta (os sinais deles ainda são
    // do "high"; o "low" passa a medi-los a partir da próxima).
    const activeStats = viewerStats.filter((v) => !demoted.has(v.viewerId));
    promoteRecoveredViewers(activeStats);
    const dbgDroppedHigh = tickAimd(ntAimdHigh, "high", bitrateBps, targetFps, activeStats);
    tickAimd(ntAimdLow, "low", SIMULCAST_LOW_BITRATE_BPS, SIMULCAST_LOW_FPS, activeStats);
    if (nativeCapture.hasEncoderTier("high-h264")) {
      tickAimd(ntAimdCompatHigh, "high-h264", bitrateBps, targetFps, activeStats);
      tickAimd(ntAimdCompatLow, "low-h264", SIMULCAST_LOW_BITRATE_BPS, SIMULCAST_LOW_FPS, activeStats);
    }

    // `audioRms`/`audioSources` só existem com áudio nativo ativo — diagnóstico pra confirmar AO
    // VIVO quais apps o mixer tá capturando e se tem som passando (ver AudioCaptureCore.h).
    // `audioLag`/`audioLate` = folga do mixer (se `audioLate` > 0, `kMixLatency` tá curto).
    if (ntHwnd !== null) tickAppGpuBoost(dbgAcquired);
    let audioInfo = ntHwnd !== null ? `appGpuBoost=${ntAppBoost} ` : "";
    audioInfo += "audio=off";
    if (ntAudioActive) {
      const mix = nativeCapture.getAudioMixStats();
      audioInfo = (ntHwnd !== null ? `appGpuBoost=${ntAppBoost} ` : "") + `audioRms=${nativeCapture.getAudioRms().toFixed(5)} audioSources=[${nativeCapture.getAudioSources().join(",")}] audioLag=${mix.maxArrivalLagMs.toFixed(1)}ms audioLate=${mix.lateSamples}`;
    }
    console.log(
      `[native-transport] acquired=${dbgAcquired} timeouts=${dbgTimeouts} encodedPackets=${dbgEncodedPackets} emptyEncodeCalls=${dbgEncodedEmptyCalls} sendOk=${dbgSendOk} sendFail=${dbgSendFail} bytes=${dbgBytes} viewersConnected=${nativeCapture.transportConnectedCount()} bitrateHighBps=${ntAimdHigh.currentBitrateBps} bitrateLowBps=${ntAimdLow.currentBitrateBps} droppedHigh=${dbgDroppedHigh} ${audioInfo} ${clipRecorder.takeLogLine()}`,
    );
    dbgAcquired = dbgTimeouts = dbgEncodedPackets = dbgEncodedEmptyCalls = dbgSendOk = dbgSendFail = dbgBytes = 0;
    dbgLastLog = now;
  });


  return true;
});

ipcMain.handle("native-transport:stop", async () => {
  stopNativeTransport();
});

// Liga/desliga cursor NA HORA (não só no instante em que a transmissão começou) — pedido do
// usuário depois de notar que o toggle "Mostrar cursor" não tinha efeito nenhum durante uma
// transmissão de janela já ativa (WGC só aplicava a preferência na criação da sessão; monitor/DXGI
// já conseguia tecnicamente, só não tinha nenhuma UI que chamasse isso ao vivo).
ipcMain.handle("native-transport:set-cursor", (_event, enabled: boolean) => {
  nativeCapture?.setCursorEnabled(enabled);
});

// Troca de fonte AO VIVO no pipeline nativo (monitor↔monitor, janela↔janela, ou monitor↔janela) —
// antes bloqueado com um aviso fixo ("ainda não é suportado"). Mesma técnica do fix de resize
// (Sprint 33): para a captura+encoder atuais, troca pra fonte nova, reinicializa o(s) encoder(es)
// com o tamanho da fonte nova (`ActiveWidth/Height` em addon.cpp já lê isso sozinho da fonte ATIVA
// no momento). As sessões `TransportCore` já conectadas continuam — não dependem da captura, só
// recebem bytes do encoder; o primeiro frame do encoder novo já sai como keyframe (sessão do zero).
ipcMain.handle(
  "native-transport:swap-source",
  (_event, args: { monitorIndex?: number; hwnd?: number; showCursor: boolean }): boolean => {
    if (!nativeCapture || !ntActive) return false;

    // Log de diagnóstico pro bug pendente "troca pra monitor não funciona a partir do próprio
    // monitor ativo" (docs/TASKS.md item 6) — não achado por leitura de código (CaptureCore::Start
    // re-enumera output/DuplicateOutput do zero, sem cache aparente do monitor anterior); precisa
    // do log de qual etapa falha (ou se `startNativeCaptureSource` retorna `true` mas o vídeo
    // continua vindo do monitor errado) num teste real com 2+ monitores pra ir além de suspeita.
    console.log(
      `[native-transport] swap-source: de (monitor=${ntMonitorIndex} hwnd=${ntHwnd}) pra (monitor=${args.monitorIndex ?? "-"} hwnd=${args.hwnd ?? "-"})`,
    );

    nativeCapture.stop();
    nativeCapture.destroyEncoder();
    nativeCapture.destroyEncoderLow();
    nativeCapture.destroyEncoderTier("high-h264");
    nativeCapture.destroyEncoderTier("low-h264");
    // Sem isso, o filtro de áudio (exclusão por processo pra monitor, inclusão da árvore do hwnd
    // pra janela) continuava vinculado à fonte ANTERIOR depois de trocar de vídeo (bug real —
    // ver docs/TASKS.md). `destroyAudioCapture` é seguro chamar mesmo se áudio já não estava
    // ativo (ntAudioActive false).
    nativeCapture.destroyAudioCapture();
    ntAudioActive = false;

    const captureOk = startNativeCaptureSource(args.monitorIndex, args.hwnd);
    console.log(`[native-transport] swap-source: startNativeCaptureSource -> ${captureOk}`);
    if (!captureOk) return false;
    nativeCapture.setCursorEnabled(args.showCursor);
    ntMonitorIndex = args.monitorIndex ?? null;
    ntHwnd = args.hwnd ?? null;
    resetAppGpuBoost();
    startNativeAudioForSource(args.hwnd);

    if (!nativeCapture.initEncoder(ntTargetFps, ntBitrateBps, ntActiveCodec)) {
      console.log("[native-transport] swap-source: initEncoder falhou");
      return false;
    }
    if (!nativeCapture.initEncoderLow(SIMULCAST_LOW_FPS, SIMULCAST_LOW_BITRATE_BPS, ntActiveCodec)) {
      console.warn("[native-transport] falha ao reiniciar encoder do tier 'low' após troca de fonte — simulcast fica só com 'high'.");
    }
    restartCompatEncoders();
    return true;
  },
);
