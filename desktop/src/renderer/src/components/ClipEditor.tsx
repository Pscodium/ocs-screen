import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { clipUrl, type ClipFile } from "../../../preload/clipTypes";
import { exportTrimmedClip } from "../services/clipEditor";
import { ArrowLeftIcon, ExternalIcon, FolderIcon, PauseIcon, PlayIcon, ScissorsIcon, TrashIcon, VolumeIcon } from "./Icons";

// Editor de clipe (aba "Clipes" → clique num clipe), no estilo do editor de clipes do Discord:
// player grande, linha do tempo com miniaturas e alças de corte, e "Salvar como novo clipe" — o
// original nunca é alterado. O corte é exportado em services/clipEditor.ts.

const THUMB_COUNT = 12;
// Menor corte permitido (s) — abaixo disso as alças ficariam uma em cima da outra.
const MIN_TRIM_SEC = 0.5;
// Distância (px) do ponteiro até uma alça pra pegar a alça em vez de mover o cursor de reprodução.
const HANDLE_GRAB_PX = 12;

function formatTime(sec: number): string {
  if (!Number.isFinite(sec)) return "0:00.0";
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

type Drag = "start" | "end" | "playhead" | null;

interface Props {
  clip: ClipFile;
  onClose: () => void;
  onDeleted: () => void;
}

export function ClipEditor({ clip, onClose, onDeleted }: Props) {
  const url = clipUrl(clip.name);
  const videoRef = useRef<HTMLVideoElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const thumbsRef = useRef<HTMLDivElement>(null);
  const [duration, setDuration] = useState(0);
  const [current, setCurrent] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [volume, setVolume] = useState(1);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [drag, setDrag] = useState<Drag>(null);
  const [name, setName] = useState(`${clip.name.replace(/\.mp4$/i, "")} (corte)`);
  const [progress, setProgress] = useState<number | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string; path?: string } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const trimRef = useRef({ start: 0, end: 0 });
  trimRef.current = { start, end };

  // Metadados → duração e corte inicial = clipe inteiro.
  const onLoaded = () => {
    const v = videoRef.current;
    if (!v) return;
    setDuration(v.duration);
    setStart(0);
    setEnd(v.duration);
  };

  // Cursor de reprodução suave + loop dentro do corte enquanto toca.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = () => {
      const v = videoRef.current;
      if (v) {
        const { start: s, end: e } = trimRef.current;
        if (v.currentTime >= e || v.currentTime < s - 0.05) v.currentTime = s;
        setCurrent(v.currentTime);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.volume = volume;
  }, [volume]);

  // Tira de miniaturas: um <video> escondido pulando pelos pontos e desenhando em canvas.
  useEffect(() => {
    if (duration <= 0 || !thumbsRef.current) return;
    const container = thumbsRef.current;
    const canvases = Array.from(container.querySelectorAll("canvas"));
    const probe = document.createElement("video");
    probe.muted = true;
    probe.preload = "auto";
    probe.crossOrigin = "anonymous";
    probe.src = url;
    let cancelled = false;
    const seek = (t: number) =>
      new Promise<void>((resolve) => {
        const done = () => {
          probe.removeEventListener("seeked", done);
          resolve();
        };
        probe.addEventListener("seeked", done);
        probe.currentTime = t;
      });
    probe.addEventListener(
      "loadeddata",
      async () => {
        for (let i = 0; i < canvases.length && !cancelled; i++) {
          await seek(Math.min(duration - 0.05, ((i + 0.5) / canvases.length) * duration));
          const c = canvases[i];
          const ctx = c.getContext("2d");
          if (!ctx || cancelled) break;
          const ratio = probe.videoWidth / Math.max(1, probe.videoHeight);
          const h = c.height;
          const w = h * ratio;
          ctx.drawImage(probe, (c.width - w) / 2, 0, w, h);
        }
        probe.removeAttribute("src");
        probe.load();
      },
      { once: true },
    );
    return () => {
      cancelled = true;
      probe.removeAttribute("src");
      probe.load();
    };
  }, [duration, url]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      if (v.currentTime < trimRef.current.start || v.currentTime >= trimRef.current.end - 0.05) v.currentTime = trimRef.current.start;
      void v.play();
    } else {
      v.pause();
    }
  }, []);

  const seekTo = (t: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = t;
    setCurrent(t);
  };

  // Atalhos: espaço = tocar/pausar, Esc = voltar, I/O = marcar início/fim no cursor.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement) return;
      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      } else if (e.key === "Escape" && progress === null) {
        onClose();
      } else if (e.key.toLowerCase() === "i") {
        const t = videoRef.current?.currentTime ?? 0;
        setStart(Math.min(t, trimRef.current.end - MIN_TRIM_SEC));
      } else if (e.key.toLowerCase() === "o") {
        const t = videoRef.current?.currentTime ?? 0;
        setEnd(Math.max(t, trimRef.current.start + MIN_TRIM_SEC));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePlay, onClose, progress]);

  // Cancela exportação em andamento ao sair do editor.
  useEffect(() => () => abortRef.current?.abort(), []);

  const timeAt = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || duration <= 0) return 0;
    return Math.min(duration, Math.max(0, ((clientX - rect.left) / rect.width) * duration));
  };

  const onTrackDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (duration <= 0 || progress !== null) return;
    const rect = trackRef.current!.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const startX = (start / duration) * rect.width;
    const endX = (end / duration) * rect.width;
    let mode: Drag = "playhead";
    if (Math.abs(x - startX) <= HANDLE_GRAB_PX) mode = "start";
    else if (Math.abs(x - endX) <= HANDLE_GRAB_PX) mode = "end";
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag(mode);
    videoRef.current?.pause();
    applyDrag(mode, e.clientX);
  };

  const applyDrag = (mode: Drag, clientX: number) => {
    const t = timeAt(clientX);
    if (mode === "start") {
      const s = Math.min(t, trimRef.current.end - MIN_TRIM_SEC);
      setStart(Math.max(0, s));
      seekTo(Math.max(0, s));
    } else if (mode === "end") {
      const en = Math.max(t, trimRef.current.start + MIN_TRIM_SEC);
      setEnd(Math.min(duration, en));
      seekTo(Math.min(duration, en));
    } else if (mode === "playhead") {
      seekTo(t);
    }
  };

  const isFullClip = start <= 0.05 && end >= duration - 0.05;

  const save = async () => {
    if (progress !== null || duration <= 0) return;
    videoRef.current?.pause();
    setMessage(null);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      let path: string | null;
      if (isFullClip) {
        path = await window.screenshare.clip.duplicate(clip.path, name);
      } else {
        setProgress(0);
        const data = await exportTrimmedClip(url, { startSec: start, endSec: end }, setProgress);
        if (controller.signal.aborted) return;
        path = await window.screenshare.clip.saveEdited(name, data);
      }
      if (!path) throw new Error("O app não conseguiu gravar o arquivo.");
      const savedName = path.split(/[\\/]/).pop() ?? path;
      setMessage({ kind: "ok", text: `Salvo como "${savedName}".`, path });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        setMessage({ kind: "error", text: `Não deu pra salvar o corte: ${err instanceof Error ? err.message : String(err)}` });
      }
    } finally {
      setProgress(null);
      abortRef.current = null;
    }
  };

  const remove = async () => {
    if (!window.confirm(`Mover "${clip.name}" pra lixeira?`)) return;
    await window.screenshare.clip.remove(clip.path);
    onDeleted();
  };

  const pct = (t: number) => (duration > 0 ? `${(t / duration) * 100}%` : "0%");
  const busy = progress !== null;

  return (
    <div className="clip-editor">
      <div className="clip-editor-head">
        <button className="icon-btn" onClick={onClose} title="Voltar pros clipes (Esc)" disabled={busy}>
          <ArrowLeftIcon size={16} />
        </button>
        <span className="clip-editor-title" title={clip.name}>
          {clip.name.replace(/\.mp4$/i, "")}
        </span>
        <div className="clip-editor-head-actions">
          <button className="icon-btn" onClick={() => void window.screenshare.clip.open(clip.path)} title="Abrir no player do Windows">
            <ExternalIcon size={15} />
          </button>
          <button className="icon-btn" onClick={() => void window.screenshare.clip.show(clip.path)} title="Mostrar na pasta">
            <FolderIcon size={15} />
          </button>
          <button className="icon-btn" onClick={() => void remove()} title="Mover pra lixeira" disabled={busy}>
            <TrashIcon size={15} />
          </button>
        </div>
      </div>

      <div className="clip-editor-stage" onClick={togglePlay}>
        <video
          ref={videoRef}
          src={url}
          crossOrigin="anonymous"
          preload="auto"
          onLoadedMetadata={onLoaded}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onSeeked={() => setCurrent(videoRef.current?.currentTime ?? 0)}
        />
        {!playing && (
          <span className="clip-editor-bigplay">
            <PlayIcon size={26} />
          </span>
        )}
      </div>

      <div className="clip-editor-controls">
        <button className="icon-btn" onClick={togglePlay} title={playing ? "Pausar (espaço)" : "Tocar (espaço)"}>
          {playing ? <PauseIcon size={16} /> : <PlayIcon size={16} />}
        </button>
        <span className="clip-editor-time">
          {formatTime(current)} / {formatTime(duration)}
        </span>
        <span className="clip-editor-volume" title="Volume (só na prévia)">
          <VolumeIcon size={15} level={volume === 0 ? "off" : volume < 0.5 ? "low" : "high"} />
          <input type="range" min={0} max={1} step={0.01} value={volume} onChange={(e) => setVolume(Number(e.target.value))} />
        </span>
      </div>

      <div
        ref={trackRef}
        className={`clip-timeline ${drag ? "clip-timeline-dragging" : ""}`}
        onPointerDown={onTrackDown}
        onPointerMove={(e) => drag && applyDrag(drag, e.clientX)}
        onPointerUp={() => setDrag(null)}
        onPointerCancel={() => setDrag(null)}
      >
        <div ref={thumbsRef} className="clip-timeline-thumbs">
          {Array.from({ length: THUMB_COUNT }, (_, i) => (
            <canvas key={i} width={160} height={90} />
          ))}
        </div>
        <div className="clip-timeline-dim" style={{ left: 0, width: pct(start) }} />
        <div className="clip-timeline-dim" style={{ left: pct(end), right: 0 }} />
        <div className="clip-timeline-range" style={{ left: pct(start), width: `calc(${pct(end)} - ${pct(start)})` }}>
          <span className="clip-timeline-handle clip-timeline-handle-start" />
          <span className="clip-timeline-handle clip-timeline-handle-end" />
        </div>
        <div className="clip-timeline-playhead" style={{ left: pct(current) }} />
      </div>

      <div className="clip-editor-trim-info">
        <ScissorsIcon size={14} />
        <span>
          {formatTime(start)} – {formatTime(end)} · <strong>{formatTime(Math.max(0, end - start))}</strong>
        </span>
        <span className="clip-editor-hint">Arraste as alças · I/O marcam início/fim no cursor</span>
      </div>

      <div className="clip-editor-footer">
        <label className="clip-editor-name">
          <span>Nome do novo clipe</span>
          <input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} disabled={busy} />
        </label>
        <div className="clip-editor-footer-actions">
          <button
            className="btn-secondary"
            disabled={busy || isFullClip}
            onClick={() => {
              setStart(0);
              setEnd(duration);
            }}
          >
            Restaurar
          </button>
          {busy ? (
            <button className="btn-secondary" onClick={() => abortRef.current?.abort()}>
              Cancelar
            </button>
          ) : (
            <button className="btn-primary" disabled={duration <= 0 || !name.trim()} onClick={() => void save()}>
              Salvar como novo clipe
            </button>
          )}
        </div>
      </div>

      {busy && (
        <div className="clip-editor-progress">
          <div className="clip-editor-progress-bar" style={{ width: `${Math.round((progress ?? 0) * 100)}%` }} />
          <span>Salvando corte... {Math.round((progress ?? 0) * 100)}%</span>
        </div>
      )}
      {message && (
        <p className={`clip-editor-message ${message.kind === "error" ? "clip-editor-message-error" : ""}`}>
          {message.text}
          {message.path && (
            <button className="link-btn" onClick={() => void window.screenshare.clip.show(message.path!)}>
              Mostrar na pasta
            </button>
          )}
        </p>
      )}
    </div>
  );
}
