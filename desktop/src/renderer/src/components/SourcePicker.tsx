import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { CaptureSource } from "../../../preload/index";
import { isNativeCaptureAvailable } from "../services/nativeCapture";
import { usePerformanceMode } from "../hooks/usePerformanceMode";
import { AudioAppsSettings } from "./AudioAppsSettings";
import { AppWindowIcon, MonitorIcon } from "./Icons";

type Tab = "screen" | "window";
type Scope = "all" | Tab;

// Checagem barata de janelas abertas (EnumWindows no main) — só relista janelas quando ela muda.
const POLL_WINDOWS_MS = 1500;
// Miniaturas de tela NÃO são refeitas periodicamente: `getSources` tira print de todos os monitores
// no main (medido 2026-12-03: era o pico de CPU do app parado, a cada 4s). A print é refeita só quando
// os monitores mudam (assinatura barata, `capture:display-signature`) ou quando o seletor volta a ficar
// visível — o tempo real fica com o preview ao vivo (fora do modo leve).

// Captura nativa: telas ganham o índice de monitor equivalente (DXGI — ordem de enumeração do
// Electron/Chromium e do EnumOutputs é a mesma que o Windows expõe; testado com 1 monitor,
// multi-monitor cai de volta pro desktopCapturer se não bater) e janelas o HWND, que vem embutido
// no id do desktopCapturer ("window:<hwnd>:<n>" no Windows) — ver capture.ts/docs/NATIVE_CAPTURE.md.
// O índice de monitor depende da ordem da lista completa de telas — por isso só listas que contêm
// TODAS as telas (escopo "all" ou "screen") passam por aqui com telas.
function tagSources(list: CaptureSource[], nativeAvailable: boolean): CaptureSource[] {
  let screenIndex = 0;
  return list.map((source) => {
    if (source.type === "screen" && nativeAvailable) return { ...source, nativeMonitorIndex: screenIndex++ };
    if (source.type === "window" && nativeAvailable) {
      const match = source.id.match(/^window:(-?\d+):/);
      if (match) return { ...source, nativeWindowHandle: Number(match[1]) };
    }
    return source;
  });
}

// Mantém a ordem que o usuário já está vendo (tile não pula de lugar a cada atualização): atualiza
// as que continuam, some com as fechadas, novas vão pro fim. Fontes fora do `scope` relistado ficam
// intactas (mesmo objeto — o tile memoizado nem re-renderiza).
function mergeSources(prev: CaptureSource[] | null, fresh: CaptureSource[], scope: Scope): CaptureSource[] {
  if (!prev) return fresh;
  const inScope = (s: CaptureSource) => scope === "all" || s.type === scope;
  const byId = new Map(fresh.map((s) => [s.id, s]));
  const kept = prev.flatMap((s) => {
    if (!inScope(s)) return [s];
    const next = byId.get(s.id);
    return next ? [next] : [];
  });
  const known = new Set(prev.map((s) => s.id));
  return [...kept, ...fresh.filter((s) => !known.has(s.id))];
}

// Lista de telas/janelas do seletor. `getSources` trava a thread main enquanto tira as miniaturas
// (numa transmissão no ar isso é engasgo no vídeo), então nada aqui relista à toa:
// - janelas: só quando a lista barata de janelas de topo muda;
// - telas: só fora do ar, quando os monitores mudam ou o seletor volta a ficar visível (ao vivo,
//   relistar telas pausa a captura nativa de monitor — ver main `capture:list-sources`);
// - nada com `active` falso (outra aba do app, modal por cima) ou com a janela escondida/minimizada.
function useCaptureSources(
  active: boolean,
  live: boolean,
  tab: Tab,
  onFirstLoad: (sources: CaptureSource[]) => void,
  screensLiveRef: RefObject<boolean>,
) {
  const [sources, setSources] = useState<CaptureSource[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const activeRef = useRef(active);
  const tabRef = useRef(tab);
  activeRef.current = active;
  tabRef.current = tab;
  const wakeRef = useRef<() => void>(() => {});

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let knownWindows: string | null = null;
    let knownDisplays: string | null = null;
    // Print das telas desatualizada (seletor voltou a ficar visível) — refaz na aba "Telas".
    let screensStale = false;
    let busy = false;

    const load = async (scope: Scope) => {
      const options = scope === "window" ? { windowsOnly: true } : scope === "screen" ? { screensOnly: true } : undefined;
      const [list, nativeAvailable] = await Promise.all([
        window.screenshare.capture.listSources(options),
        isNativeCaptureAvailable(),
      ]);
      if (cancelled) return;
      const fresh = tagSources(list, nativeAvailable);
      setSources((prev) => mergeSources(prev, fresh, scope));
      if (scope !== "window") screensStale = false;
      return fresh;
    };

    const tick = async () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (busy || cancelled) return;
      busy = true;
      try {
        if (activeRef.current && !document.hidden) {
          const windows = (await window.screenshare.capture.topLevelWindows()).sort((x, y) => x - y).join(",");
          if (cancelled) return;
          if (knownWindows !== null && windows !== knownWindows) await load("window");
          knownWindows = windows;
          const displays = await window.screenshare.capture.displaySignature();
          if (cancelled) return;
          const displaysChanged = knownDisplays !== null && displays !== knownDisplays;
          knownDisplays = displays;
          if (displaysChanged) screensStale = true;
          if (!live && screensStale && (displaysChanged || (!screensLiveRef.current && tabRef.current === "screen"))) await load("screen");
        }
      } catch {
        // Falha pontual de relistagem — mantém o que já está na tela e tenta no próximo ciclo.
      } finally {
        busy = false;
        if (!cancelled) timer = setTimeout(tick, POLL_WINDOWS_MS);
      }
    };
    wakeRef.current = () => {
      // Volta a ficar visível/ativo: força miniatura de tela nova no próximo ciclo, que roda já.
      screensStale = true;
      tick();
    };

    busy = true;
    load("all")
      .then((fresh) => {
        if (fresh) onFirstLoad(fresh);
        return window.screenshare.capture.topLevelWindows();
      })
      .then((w) => {
        knownWindows = w.sort((x, y) => x - y).join(",");
      })
      .catch(() => {
        if (!cancelled) setError("Não foi possível listar telas/janelas.");
      })
      .finally(() => {
        busy = false;
        if (!cancelled) timer = setTimeout(tick, POLL_WINDOWS_MS);
      });

    const onVisibility = () => {
      if (!document.hidden && activeRef.current) wakeRef.current();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // Monta uma vez — `active`/`tab` são lidos por ref a cada ciclo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live]);

  // Reativou (voltou pra aba de transmitir, modal fechou) — atualiza sem esperar o próximo ciclo.
  useEffect(() => {
    if (active) wakeRef.current();
  }, [active]);

  return { sources, error };
}

interface SourceBrowserProps {
  // Falso com outra aba do app por cima: para relistagem e miniaturas ao vivo (o DWM desenha por
  // cima de tudo, inclusive de modais).
  active: boolean;
  // Troca de fonte ao vivo — não relista telas (ver useCaptureSources).
  live?: boolean;
  // Fonte que está iniciando (spinner no tile, demais bloqueados).
  pendingId: string | null;
  onPick: (source: CaptureSource) => void;
  footer?: ReactNode;
}

export function SourceBrowser({ active, live = false, pendingId, onPick, footer }: SourceBrowserProps) {
  const [tab, setTab] = useState<Tab>("screen");
  const onFirstLoad = useCallback((fresh: CaptureSource[]) => {
    if (!fresh.some((s) => s.type === "screen") && fresh.some((s) => s.type === "window")) setTab("window");
  }, []);
  // Preview ao vivo das telas rodando: a miniatura estática periódica (getSources trava o main) sobra.
  const screensLiveRef = useRef(false);
  const { sources, error } = useCaptureSources(active, live, tab, onFirstLoad, screensLiveRef);

  const bodyRef = useRef<HTMLDivElement>(null);
  // Modo leve (Configuração): nada ao vivo — telas e janelas ficam na print (refeita quando a lista
  // de origens muda ou o seletor volta a ficar visível).
  const performanceMode = usePerformanceMode();
  useLiveThumbnails(bodyRef, active && tab === "window" && pendingId === null && !performanceMode, sources);
  // Ao vivo (troca de fonte) não: um 2º capturer do mesmo monitor disputa a duplicação DXGI com a
  // captura nativa em uso.
  // Clipe sem transmissão ligado: a captura do monitor principal é dele — um 2º capturer do mesmo
  // monitor (preview do Chromium) impediria o clipe de começar. Esse tile mostra a miniatura que o
  // próprio clipe gera (StandbyScreenPreview); os outros monitores seguem com o preview normal.
  const { monitor: standbyMonitor, otherScreenPreviews } = useClipStandbyMonitor();
  const screenPreviewsOn = active && !live && tab === "screen" && pendingId === null && !performanceMode;
  const screenStreams = useLiveScreenPreviews(screenPreviewsOn && otherScreenPreviews, sources, standbyMonitor);
  screensLiveRef.current = screenStreams.size > 0;

  const filtered = useMemo(() => sources?.filter((s) => s.type === tab) ?? [], [sources, tab]);
  const screenCount = sources?.filter((s) => s.type === "screen").length ?? 0;
  const windowCount = sources?.filter((s) => s.type === "window").length ?? 0;

  // Callback estável pros tiles memoizados — senão todos re-renderizam a cada atualização.
  const pickRef = useRef(onPick);
  pickRef.current = onPick;
  const handlePick = useCallback((source: CaptureSource) => pickRef.current(source), []);

  return (
    <div className="source-browser">
      <div className="source-browser-head">
        <h2 className="source-browser-title">Escolha o que compartilhar</h2>
        <div className="segmented" role="tablist">
          <button
            role="tab"
            aria-selected={tab === "screen"}
            className={`segmented-btn ${tab === "screen" ? "segmented-btn-active" : ""}`}
            onClick={() => setTab("screen")}
          >
            <MonitorIcon size={15} />
            Telas
            {screenCount > 0 && <span className="segmented-count">{screenCount}</span>}
          </button>
          <button
            role="tab"
            aria-selected={tab === "window"}
            className={`segmented-btn ${tab === "window" ? "segmented-btn-active" : ""}`}
            onClick={() => setTab("window")}
          >
            <AppWindowIcon size={15} />
            Janelas
            {windowCount > 0 && <span className="segmented-count">{windowCount}</span>}
          </button>
        </div>
      </div>

      {error && <p className="error-text source-browser-error">{error}</p>}

      <div className="source-browser-body" ref={bodyRef}>
        {!sources && !error && (
          <div className={`source-grid source-grid-${tab}`}>
            {Array.from({ length: tab === "screen" ? 2 : 6 }).map((_, i) => (
              <div key={i} className="source-tile-skeleton" />
            ))}
          </div>
        )}

        {sources && filtered.length === 0 && (
          <div className="empty-state">
            <p className="empty-state-title">Nada encontrado aqui.</p>
            <p className="empty-state-hint">
              {tab === "window" ? "Abra a janela que quer mostrar — ela aparece aqui sozinha." : "Nenhum monitor disponível."}
            </p>
          </div>
        )}

        {sources && filtered.length > 0 && (
          <div className={`source-grid source-grid-${tab}`}>
            {filtered.map((source) => (
              <SourceTile
                key={source.id}
                source={source}
                pending={pendingId === source.id}
                disabled={pendingId !== null}
                onPick={handlePick}
                liveStream={screenStreams.get(source.id)}
                standbyPreview={screenPreviewsOn && source.type === "screen" && source.nativeMonitorIndex === standbyMonitor}
              />
            ))}
          </div>
        )}
      </div>
      {footer}
    </div>
  );
}

const SourceTile = memo(function SourceTile({
  source,
  pending,
  disabled,
  onPick,
  liveStream,
  standbyPreview = false,
}: {
  source: CaptureSource;
  pending: boolean;
  disabled: boolean;
  onPick: (source: CaptureSource) => void;
  liveStream?: MediaStream;
  standbyPreview?: boolean;
}) {
  // Defesa extra além do filtro no main process (`capture:list-sources`, thumbnail.isEmpty()):
  // se uma miniatura ainda assim vier corrompida/vazia, o navegador desenharia o ícone de imagem
  // quebrada + o `alt` como texto solto por cima do card (não respeita object-fit/overflow do
  // container). Troca por um placeholder controlado (ícone do app se tiver, senão a inicial do
  // nome) — igual ao "sem preview" que o Discord mostra pra esses casos.
  const [thumbnailBroken, setThumbnailBroken] = useState(false);

  return (
    <button
      className={`source-tile ${pending ? "source-tile-pending" : ""}`}
      onClick={() => onPick(source)}
      disabled={disabled}
    >
      <div className="source-thumb" data-live-hwnd={source.nativeWindowHandle}>
        {thumbnailBroken ? (
          <div className="source-thumb-img source-thumb-fallback">
            {source.appIconDataUrl ? (
              <img src={source.appIconDataUrl} alt="" className="source-thumb-fallback-icon" />
            ) : (
              <span>{source.name.charAt(0).toUpperCase()}</span>
            )}
          </div>
        ) : (
          <img
            src={source.thumbnailDataUrl}
            alt=""
            className="source-thumb-img"
            decoding="async"
            draggable={false}
            onError={() => setThumbnailBroken(true)}
          />
        )}
        {liveStream && <LiveScreenVideo stream={liveStream} />}
        {standbyPreview && <StandbyScreenPreview />}
        {pending && (
          <div className="source-thumb-spinner">
            <span className="spinner" />
          </div>
        )}
      </div>
      <span className="source-tile-label" title={source.name}>
        {source.appIconDataUrl ? (
          <img src={source.appIconDataUrl} alt="" className="source-tile-icon" draggable={false} />
        ) : source.type === "screen" ? (
          <MonitorIcon size={14} />
        ) : (
          <AppWindowIcon size={14} />
        )}
        <span className="source-tile-name">{source.name}</span>
        {/* CTA na linha do nome, não no meio da miniatura: a miniatura ao vivo das janelas é
            desenhada pelo DWM POR CIMA do HTML e escondia o botão central só nesses tiles. */}
        <span className="source-tile-cta">{pending ? "Iniciando..." : "Transmitir"}</span>
      </span>
    </button>
  );
});

interface SourcePickerProps {
  onSelect: (source: CaptureSource) => void;
  onCancel: () => void;
}

// Troca de fonte AO VIVO (aberto pelo widget): sobrepõe tudo, expande a janela e reaproveita as
// configurações já em uso — só dá pra ajustar quais apps entram no áudio (aplica na hora).
export function SourcePicker({ onSelect, onCancel }: SourcePickerProps) {
  const [pendingId, setPendingId] = useState<string | null>(null);

  useEffect(() => {
    window.screenshare.window.setPickerMode(true);
    return () => window.screenshare.window.setPickerMode(false);
  }, []);

  return (
    <div className="picker-overlay">
      <div className="picker-header">
        <button className="picker-back" onClick={onCancel}>
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
            <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20z" />
          </svg>
          Voltar pra transmissão
        </button>
      </div>
      <div className="setup-layout">
        <aside className="setup-sidebar">
          <section className="setup-section">
            <h3 className="setup-section-title">Áudio da transmissão</h3>
            <AudioAppsSettings />
          </section>
        </aside>
        <SourceBrowser
          active
          live
          pendingId={pendingId}
          onPick={(source) => {
            if (pendingId) return;
            setPendingId(source.id);
            onSelect(source);
          }}
          footer={<p className="source-browser-hint">A troca é instantânea pros espectadores — a sala e o link continuam os mesmos.</p>}
        />
      </div>
    </div>
  );
}

// Preview AO VIVO das telas: o DWM só faz miniatura de janela, não de monitor — então cada tela
// vira um capturer do Chromium pequeno (≤480px, ≤15fps; o downscale é na GPU, custo de CPU baixo,
// ~1–2% por monitor). Só existe com a aba "Telas" visível, fora do ar e sem nada iniciando: some ao
// trocar de aba, abrir modal, minimizar ou clicar pra transmitir (libera a duplicação DXGI antes da
// captura nativa subir). Falhou? Fica a miniatura estática de sempre.
const SCREEN_PREVIEW_MAX_WIDTH = 480;
const SCREEN_PREVIEW_FPS = 15;

// Índice (DXGI) do monitor que o clipe sem transmissão grava — o principal, na origem (0,0), igual
// ao main (clipStandby.ts) — e se o preview ao vivo das outras telas pode rodar junto.
// monitor null = clipe sem transmissão desligado.
function useClipStandbyMonitor(): { monitor: number | null; otherScreenPreviews: boolean } {
  const [wanted, setWanted] = useState(false);
  const [coexist, setCoexist] = useState(true);
  const [primary, setPrimary] = useState<number | null>(null);
  useEffect(() => {
    const apply = (st: { settings: { enabled: boolean; recordWithoutStream: boolean }; otherScreenPreviews: boolean }) => {
      setWanted(st.settings.enabled && st.settings.recordWithoutStream);
      setCoexist(st.otherScreenPreviews);
    };
    window.screenshare.clip.getStatus().then(apply).catch(() => {});
    window.screenshare.nativeCapture
      .listMonitors()
      .then((monitors) => setPrimary(monitors.find((m) => m.x === 0 && m.y === 0)?.index ?? 0))
      .catch(() => setPrimary(0));
    return window.screenshare.clip.onStatus(apply);
  }, []);
  return { monitor: wanted ? primary ?? 0 : null, otherScreenPreviews: !wanted || coexist };
}

// Miniatura ao vivo vinda do clipe sem transmissão (~15 quadros/s, reduzida na GPU pela worker do
// clipe) — por cima da estática, igual ao LiveScreenVideo.
const STANDBY_PREVIEW_INTERVAL_MS = 66;
function StandbyScreenPreview() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      if (!document.hidden) {
        try {
          const frame = await window.screenshare.clip.standbyPreview();
          const canvas = canvasRef.current;
          if (cancelled) return;
          if (frame && canvas) {
            if (canvas.width !== frame.width || canvas.height !== frame.height) {
              canvas.width = frame.width;
              canvas.height = frame.height;
            }
            const pixels = new Uint8ClampedArray(frame.data.buffer as ArrayBuffer, frame.data.byteOffset, frame.data.byteLength);
            canvas.getContext("2d")?.putImageData(new ImageData(pixels, frame.width, frame.height), 0, 0);
            setReady(true);
          }
        } catch {
          // Clipe reiniciando — tenta no próximo quadro.
        }
      }
      if (!cancelled) timer = setTimeout(tick, STANDBY_PREVIEW_INTERVAL_MS);
    };
    tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);
  return <canvas ref={canvasRef} className="source-thumb-img source-thumb-live" style={ready ? undefined : { visibility: "hidden" }} />;
}

function useLiveScreenPreviews(enabled: boolean, sources: CaptureSource[] | null, skipMonitor: number | null = null): Map<string, MediaStream> {
  const [streams, setStreams] = useState<Map<string, MediaStream>>(() => new Map());
  const [hidden, setHidden] = useState(() => document.hidden);
  useEffect(() => {
    const onVisibility = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  const screenIds = useMemo(
    () =>
      (sources ?? [])
        .filter((s) => s.type === "screen" && (skipMonitor === null || s.nativeMonitorIndex !== skipMonitor))
        .map((s) => s.id)
        .join("|"),
    [sources, skipMonitor],
  );

  useEffect(() => {
    if (!enabled || hidden || !screenIds) return;
    let cancelled = false;
    const opened: MediaStream[] = [];
    for (const id of screenIds.split("|")) {
      const constraints = {
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: "desktop",
            chromeMediaSourceId: id,
            maxWidth: SCREEN_PREVIEW_MAX_WIDTH,
            maxHeight: SCREEN_PREVIEW_MAX_WIDTH,
            maxFrameRate: SCREEN_PREVIEW_FPS,
          },
        },
      };
      navigator.mediaDevices
        .getUserMedia(constraints as unknown as MediaStreamConstraints)
        .then((stream) => {
          if (cancelled) {
            stream.getTracks().forEach((t) => t.stop());
            return;
          }
          opened.push(stream);
          setStreams((prev) => new Map(prev).set(id, stream));
        })
        .catch(() => {
          // Sem preview ao vivo pra essa tela — a miniatura estática continua.
        });
    }
    return () => {
      cancelled = true;
      opened.forEach((s) => s.getTracks().forEach((t) => t.stop()));
      setStreams(new Map());
    };
  }, [enabled, hidden, screenIds]);

  return streams;
}

function LiveScreenVideo({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream;
  }, [stream]);
  return <video ref={ref} className="source-thumb-img source-thumb-live" autoPlay muted playsInline />;
}

// Miniaturas AO VIVO das janelas: o DWM desenha o conteúdo atual de cada janela por cima do tile
// (ver addon.cpp `ThumbnailsUpdate`) — aqui só informa onde cada tile está (pixels físicos da área
// cliente) e a área visível do corpo rolável, sempre que algo pode ter mexido no layout. A
// miniatura estática continua embaixo (aparece se o DWM não registrar a janela).
function useLiveThumbnails(bodyRef: RefObject<HTMLDivElement | null>, enabled: boolean, sources: CaptureSource[] | null) {
  useEffect(() => {
    const body = bodyRef.current;
    const clear = () => window.screenshare.capture.setLiveThumbnails([], { x: 0, y: 0, w: 0, h: 0 });
    if (!enabled || !body) {
      clear();
      return;
    }
    let frame = 0;
    let lastSent = "";
    const send = () => {
      frame = 0;
      const dpr = window.devicePixelRatio;
      const clipRect = body.getBoundingClientRect();
      const items = [...body.querySelectorAll<HTMLElement>("[data-live-hwnd]")].map((el) => {
        const r = el.getBoundingClientRect();
        return { hwnd: Number(el.dataset.liveHwnd), x: r.left * dpr, y: r.top * dpr, w: r.width * dpr, h: r.height * dpr };
      });
      const clip = { x: clipRect.left * dpr, y: clipRect.top * dpr, w: clipRect.width * dpr, h: clipRect.height * dpr };
      // A rede de segurança abaixo chama isso a cada 500ms — sem mudança, nem atravessa o IPC.
      const key = JSON.stringify([items, clip]);
      if (key === lastSent) return;
      lastSent = key;
      window.screenshare.capture.setLiveThumbnails(items, clip);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(send);
    };
    schedule();
    body.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const observer = new ResizeObserver(schedule);
    observer.observe(body);
    // Janela redimensionando e fontes mudando de tamanho — rede de segurança.
    const interval = setInterval(schedule, 500);
    return () => {
      body.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      observer.disconnect();
      clearInterval(interval);
      if (frame) cancelAnimationFrame(frame);
      clear();
    };
  }, [bodyRef, enabled, sources]);
}
