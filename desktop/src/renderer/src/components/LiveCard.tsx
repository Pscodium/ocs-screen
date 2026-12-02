import { useEffect, useRef, useState } from "react";
import { ConnectionState } from "livekit-client";
import type { BroadcastInfo } from "../hooks/useBroadcast";
import { SourcePicker } from "./SourcePicker";
import { isSoftwareEncoder } from "../services/codecs";
import type { CaptureSource, RoomSocialMessage } from "../../../preload/index";
import { useNow } from "../hooks/useNow";
import { LivePreview } from "./LivePreview";
import { LiveClipsPanel } from "./LiveClipsPanel";
import { formatDuration, viewersLabel } from "../utils/format";
import {
  AlertIcon,
  BoltIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  CursorIcon,
  EyeIcon,
  EyeOffIcon,
  FilmIcon,
  LockIcon,
  PingIcon,
  StopIcon,
  SwapIcon,
  VolumeIcon,
} from "./Icons";

const PREVIEW_PREF_KEY = "ocs.livePreview";

function readPreviewPref(): boolean {
  try {
    return localStorage.getItem(PREVIEW_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

interface LiveCardProps {
  info: BroadcastInfo;
  swapping: boolean;
  onStop: () => void;
  onSwapSource: (source: CaptureSource) => void;
  onOptimizeCodec: () => void;
  optimizingCodec: boolean;
  onToggleCursor: () => void;
}

// Codecs pesados de codificar por software (AV1/VP9 usam libaom/libvpx, muito mais caros em CPU
// que H.264 por software) — só esses valem a troca forçada pra H.264. H.264 por software
// (openh264) já é o mais leve que existe, forçar de novo não ajudaria em nada.
function isHeavyCodec(codec: string): boolean {
  return codec.toUpperCase() === "AV1" || codec.toUpperCase() === "VP9";
}

// "1920 × 1080" → "1080p" — o widget tem largura fixa (WIDGET_SIZE no main), a resolução exata
// fica no tooltip.
function compactResolution(resolution: string): string {
  const match = resolution.match(/(\d+)\s*×\s*(\d+)/);
  if (!match) return resolution;
  const height = Number(match[2]);
  if (height >= 2160) return "4K";
  if (height >= 1440) return "1440p";
  if (height >= 1080) return "1080p";
  if (height >= 720) return "720p";
  return `${height}p`;
}

// Ping/desenho/reações dos espectadores — escolha do host lembrada neste PC.
type InteractionLevel = "off" | "low" | "normal";
const INTERACTIONS_KEY = "ocs.interactions";
const NEXT_LEVEL: Record<InteractionLevel, InteractionLevel> = { normal: "low", low: "off", off: "normal" };
const LEVEL_TITLE: Record<InteractionLevel, string> = {
  normal: "Espectadores podem dar ping, desenhar e reagir (até 3 pings a cada 2s). Clique pra limitar.",
  low: "Interações limitadas: 1 ping a cada 3s por espectador. Clique pra bloquear.",
  off: "Interações bloqueadas: sem ping, desenho nem reações. Clique pra liberar.",
};

function readInteractions(): InteractionLevel {
  try {
    const v = localStorage.getItem(INTERACTIONS_KEY);
    return v === "off" || v === "low" ? v : "normal";
  } catch {
    return "normal";
  }
}

const REACTION_LIFETIME_MS = 2600;
const MAX_FLOATING_REACTIONS = 12;

// Camada social da sala (backend nativeWsRelay.ts): quem assiste com apelido + reações dos
// espectadores, que sobem no canto do widget.
function useHostSocial(enabled: boolean) {
  const [named, setNamed] = useState<string[]>([]);
  const [reactions, setReactions] = useState<{ id: number; emoji: string; nick: string; lane: number }[]>([]);
  const nextId = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    return window.screenshare.nativeTransport.onSocial((msg: RoomSocialMessage) => {
      if (msg.event === "presence") {
        setNamed(Array.isArray(msg.viewers) ? msg.viewers : []);
      } else if (msg.event === "reaction") {
        const id = nextId.current++;
        setReactions((prev) => [...prev.slice(-(MAX_FLOATING_REACTIONS - 1)), { id, emoji: msg.emoji, nick: msg.nick, lane: Math.random() }]);
        setTimeout(() => setReactions((prev) => prev.filter((r) => r.id !== id)), REACTION_LIFETIME_MS);
      }
    });
  }, [enabled]);
  return { named, reactions };
}

const connectionLabel: Record<ConnectionState, string> = {
  [ConnectionState.Connected]: "Ao vivo",
  [ConnectionState.Connecting]: "Conectando",
  [ConnectionState.Reconnecting]: "Reconectando",
  [ConnectionState.Disconnected]: "Desconectado",
  [ConnectionState.SignalReconnecting]: "Reconectando",
};

// Widget "ao vivo" — janela pequena sempre no topo (tamanho fixo, ver WIDGET_SIZE no main process).
// Tudo que importa de relance (estado, tempo, espectadores, link) fica visível; diagnóstico fino
// (encoder, QP, motivo de fallback) vai pro tooltip dos avisos.
export function LiveCard({
  info,
  swapping,
  onStop,
  onSwapSource,
  onOptimizeCodec,
  optimizingCodec,
  onToggleCursor,
}: LiveCardProps) {
  const [copied, setCopied] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  // Clipes salvos NESTA transmissão (o card vive do início ao fim da live, inclusive na troca de
  // fonte) — contador por transmissão, não pela pasta inteira. Cortes feitos pelo painel entram
  // na lista, mas só o atalho conta no marcador.
  const [sessionClips, setSessionClips] = useState<string[]>([]);
  const [capturedCount, setCapturedCount] = useState(0);
  const [clipsOpen, setClipsOpen] = useState(false);
  useEffect(
    () =>
      window.screenshare.clip.onSaved((path, kind) => {
        setSessionClips((prev) => (prev.includes(path) ? prev : [...prev, path]));
        if (kind === "capture") setCapturedCount((n) => n + 1);
      }),
    [],
  );
  // Card monta quando a transmissão entra no ar (e continua montado na troca de fonte) — serve de
  // início pro contador de duração.
  const [startedAt] = useState(() => Date.now());
  const now = useNow();
  const isLive = info.connectionState === ConnectionState.Connected;
  // Preview só existe no pipeline nativo (miniatura da textura de captura, ver LivePreview).
  const [previewOn, setPreviewOn] = useState(readPreviewPref);
  const showPreview = previewOn && info.nativeMode;
  const social = useHostSocial(info.nativeMode);
  const [interactions, setInteractions] = useState(readInteractions);
  useEffect(() => {
    if (info.nativeMode) void window.screenshare.nativeTransport.setInteractions(interactions);
    try {
      localStorage.setItem(INTERACTIONS_KEY, interactions);
    } catch {
      // sem storage — vale só nesta sessão do app
    }
  }, [interactions, info.nativeMode]);

  // A janela do widget cresce/encolhe com o preview (main `window:set-widget-preview`).
  useEffect(() => {
    window.screenshare.window.setWidgetPreview(showPreview);
  }, [showPreview]);
  useEffect(() => () => window.screenshare.window.setWidgetPreview(false), []);

  const togglePreview = () => {
    const next = !previewOn;
    setPreviewOn(next);
    try {
      localStorage.setItem(PREVIEW_PREF_KEY, next ? "1" : "0");
    } catch {
      // Sem storage — vale só até fechar o app.
    }
  };

  const copyLink = async () => {
    try {
      await window.screenshare.clipboard.writeText(info.viewerUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard pode falhar sem foco na janela — usuário ainda vê o link no texto.
    }
  };

  const softwareEncoding = isSoftwareEncoder(info.encoderImplementation) || info.hasSoftwareLayer;
  const encoderWarning = softwareEncoding
    ? [
        isSoftwareEncoder(info.encoderImplementation)
          ? `Codificando por software (${info.encoderImplementation}) — pode pesar a CPU.`
          : "A camada principal tá em hardware, mas pelo menos uma camada menor do simulcast caiu em software.",
        info.qualityLimitationReason && info.qualityLimitationReason !== "none"
          ? `Motivo reportado: ${info.qualityLimitationReason}.`
          : null,
        info.avgEncodeMs !== null ? `Tempo médio de encode: ${info.avgEncodeMs}ms/frame.` : null,
      ]
        .filter(Boolean)
        .join("\n")
    : null;

  const codecLabel = info.codec !== "?" ? info.codec.toUpperCase() : "—";
  const stats: { label: string; value: string; title?: string }[] = [
    { label: "Resolução", value: compactResolution(info.actualResolution), title: info.actualResolution },
    { label: "FPS", value: info.actualFps > 0 ? String(info.actualFps) : "—" },
    { label: "Bitrate", value: info.bitrateKbps > 0 ? `${(info.bitrateKbps / 1000).toFixed(1)}M` : "—", title: "Mbps enviados" },
    {
      label: "Codec",
      value: codecLabel,
      title: [
        info.encoderImplementation ? `Encoder: ${info.encoderImplementation}` : null,
        info.avgQp !== null ? `QP médio: ${info.avgQp}` : null,
      ]
        .filter(Boolean)
        .join("\n") || undefined,
    },
  ];

  return (
    <div className="live-card">
      <div className="live-head">
        <span className={`live-pill ${isLive ? "" : "live-pill-warning"}`}>
          <span className="live-dot" />
          {connectionLabel[info.connectionState]}
        </span>
        <div className="live-actions">
          {info.nativeMode && (
            <button
              className={`icon-btn ${previewOn ? "icon-btn-active" : ""}`}
              onClick={togglePreview}
              title={previewOn ? "Esconder preview" : "Mostrar preview da transmissão"}
              aria-label={previewOn ? "Esconder preview" : "Mostrar preview da transmissão"}
              aria-pressed={previewOn}
            >
              {previewOn ? <EyeIcon size={15} /> : <EyeOffIcon size={15} />}
            </button>
          )}
          {info.nativeMode && (
            <button
              className={`icon-btn ${info.cursorEnabled ? "" : "icon-btn-off"}`}
              onClick={onToggleCursor}
              title={info.cursorEnabled ? "Esconder cursor" : "Mostrar cursor"}
              aria-label={info.cursorEnabled ? "Esconder cursor" : "Mostrar cursor"}
            >
              <CursorIcon size={15} off={!info.cursorEnabled} />
            </button>
          )}
          {info.nativeMode && (
            <button
              className={`icon-btn ${interactions === "off" ? "icon-btn-off" : ""}`}
              onClick={() => setInteractions(NEXT_LEVEL[interactions])}
              title={LEVEL_TITLE[interactions]}
              aria-label={LEVEL_TITLE[interactions]}
            >
              <PingIcon size={15} level={interactions} />
            </button>
          )}
          {capturedCount > 0 && (
            <button
              key={capturedCount}
              className="icon-btn live-clips-btn"
              onClick={() => setClipsOpen(true)}
              title={`${capturedCount} ${capturedCount === 1 ? "clipe salvo" : "clipes salvos"} nesta transmissão — abrir editor`}
              aria-label={`Clipes desta transmissão (${capturedCount})`}
            >
              <FilmIcon size={15} />
              <span className="live-clips-badge">{capturedCount > 99 ? "99+" : capturedCount}</span>
            </button>
          )}
          <button
            className={`icon-btn ${swapping ? "icon-btn-spinning" : ""}`}
            onClick={() => setPickerOpen(true)}
            disabled={swapping}
            title="Trocar tela/janela"
            aria-label="Trocar tela/janela"
          >
            <SwapIcon size={15} />
          </button>
          <button className="live-stop" onClick={onStop} title="Encerrar transmissão">
            <StopIcon size={13} />
            Encerrar
          </button>
        </div>
      </div>

      <div className="live-room">
        <span className="live-room-name" title={info.roomId}>
          {info.roomId}
        </span>
        <span className="live-timer" title="Tempo no ar">
          <ClockIcon size={12} />
          {formatDuration(now - startedAt)}
        </span>
        <span className="live-room-chips">
          {info.hasPassword && (
            <span className="chip" title="Protegida por senha — mande a senha junto com o link.">
              <LockIcon size={11} />
              Senha
            </span>
          )}
          {info.isPrivate && (
            <span className="chip" title="Sala privada — não aparece na lista, só entra quem tem o link.">
              <EyeOffIcon size={11} />
              Privada
            </span>
          )}
          {info.hasAudio && (
            <span className="chip" title="Áudio da transmissão ativo">
              <VolumeIcon size={11} level="high" />
              Áudio
            </span>
          )}
        </span>
      </div>

      <div className="live-link">
        <span className="live-link-text" title={info.viewerUrl}>
          {info.viewerUrl.replace(/^https?:\/\//, "")}
        </span>
        <button className={`live-link-copy ${copied ? "live-link-copied" : ""}`} onClick={copyLink}>
          {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
          {copied ? "Copiado" : "Copiar"}
        </button>
      </div>

      {info.captureWarning && (
        <div className="live-warning" role="alert">
          <AlertIcon size={13} />
          <span>{info.captureWarning}</span>
        </div>
      )}

      {info.viewerWarning && (
        <div className="live-warning" role="alert">
          <AlertIcon size={13} />
          <span>{info.viewerWarning}</span>
        </div>
      )}

      {showPreview && <LivePreview onExpand={() => window.screenshare.viewer.open(info.viewerUrl)} />}

      <div className="live-stats">
        {stats.map((s) => (
          <div key={s.label} className="live-stat" title={s.title}>
            <span className="live-stat-value">{s.value}</span>
            <span className="live-stat-label">{s.label}</span>
          </div>
        ))}
      </div>

      <div className="live-foot">
        <span
          className="live-viewers"
          title={
            social.named.length > 0
              ? `Assistindo com apelido:\n${social.named.join("\n")}`
              : "Espectadores conectados"
          }
        >
          <EyeIcon size={13} />
          {viewersLabel(info.viewerCount)}
          {social.named.length > 0 && (
            <span className="live-viewers-names">
              · {social.named.slice(0, 2).join(", ")}
              {social.named.length > 2 && ` +${social.named.length - 2}`}
            </span>
          )}
        </span>
        <span className="live-foot-right">
          {info.packetLossPercent > 0 && (
            <span className={info.packetLossPercent >= 2 ? "live-foot-warning" : ""} title="Perda de pacotes">
              {info.packetLossPercent}% perda
            </span>
          )}
          {info.nativeFallbackReason && (
            <span className="live-foot-warning" title={info.nativeFallbackReason}>
              <AlertIcon size={12} />
              Modo compatível
            </span>
          )}
          {encoderWarning && (
            <span className="live-foot-warning" title={encoderWarning}>
              <AlertIcon size={12} />
              CPU
            </span>
          )}
          {isSoftwareEncoder(info.encoderImplementation) && isHeavyCodec(info.codec) && (
            <button
              className="live-optimize"
              onClick={onOptimizeCodec}
              disabled={optimizingCodec}
              title="Trocar pra H.264 agora — mais leve que AV1/VP9 por software. Causa um soluço curto de vídeo pros espectadores."
            >
              <BoltIcon size={12} />
              {optimizingCodec ? "Otimizando" : "Otimizar"}
            </button>
          )}
        </span>
      </div>

      {/* Diagnóstico de dev — o que em produção só aparece em tooltip, sempre visível. Só existe em
          build de dev (`import.meta.env.DEV`); o widget já nasce mais alto nesse caso. */}
      {import.meta.env.DEV && (
        <dl className="live-diag">
          <div>
            <dt>Encoder</dt>
            <dd>{info.encoderImplementation ?? "—"}</dd>
          </div>
          <div>
            <dt>QP</dt>
            <dd>{info.avgQp ?? "—"}</dd>
          </div>
          <div>
            <dt>Encode</dt>
            <dd>{info.avgEncodeMs !== null ? `${info.avgEncodeMs}ms` : "—"}</dd>
          </div>
          <div>
            <dt>Captura</dt>
            <dd>{info.captureFps !== null ? `${info.captureFps} fps` : "—"}</dd>
          </div>
          <div>
            <dt>Perda</dt>
            <dd>{info.packetLossPercent}%</dd>
          </div>
          <div>
            <dt>Limitação</dt>
            <dd>{info.qualityLimitationReason ?? "—"}</dd>
          </div>
          <div>
            <dt>SW layer</dt>
            <dd>{info.hasSoftwareLayer ? "sim" : "não"}</dd>
          </div>
        </dl>
      )}

      <div className="live-reactions" aria-hidden="true">
        {social.reactions.map((r) => (
          <span key={r.id} className="live-reaction" style={{ right: `${6 + r.lane * 18}%` }}>
            <span className="live-reaction-emoji">{r.emoji}</span>
            <span className="live-reaction-nick">{r.nick}</span>
          </span>
        ))}
      </div>

      {clipsOpen && <LiveClipsPanel sessionPaths={sessionClips} onClose={() => setClipsOpen(false)} />}

      {pickerOpen && (
        <SourcePicker
          onCancel={() => setPickerOpen(false)}
          onSelect={(source) => {
            setPickerOpen(false);
            onSwapSource(source);
          }}
        />
      )}
    </div>
  );
}
