import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import type { SocialTransport } from "../hooks/useNativeStream";
import { LockIcon, PingIcon, SmileIcon, UsersIcon } from "./Icons";

// Camada social do espectador: apelido (lembrado neste navegador), quem está assistindo e reações.
// Recursos que dependem de identidade ficam bloqueados (com o motivo) até a pessoa pôr um apelido.
// Apelido não é login — é só como a pessoa aparece pros outros.

const NICK_KEY = "ocs.viewerNick";
const NICK_MAX_LENGTH = 24;
// Mesma lista do backend (nativeWsRelay.ts `REACTION_EMOJIS`) — emoji fora dela é descartado lá.
export const REACTION_EMOJIS = ["❤️", "😂", "🔥", "👏", "😮", "👍"] as const;
const REACTION_LIFETIME_MS = 2600;
const MAX_FLOATING_REACTIONS = 24;

function readNick(): string {
  try {
    return localStorage.getItem(NICK_KEY) ?? "";
  } catch {
    return "";
  }
}

function writeNick(nick: string): void {
  try {
    if (nick) localStorage.setItem(NICK_KEY, nick);
    else localStorage.removeItem(NICK_KEY);
  } catch {
    // storage indisponível — o apelido vale só nesta aba
  }
}

export function normalizeNick(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, NICK_MAX_LENGTH);
}

export interface FloatingReaction {
  id: number;
  emoji: string;
  nick: string;
  // Posição horizontal (0–1) — espalha as reações pra não empilharem numa coluna só.
  lane: number;
}

export function useRoomSocial(transport: SocialTransport | undefined) {
  const [nick, setNickState] = useState(readNick);
  const [viewers, setViewers] = useState<string[]>([]);
  const [anonymous, setAnonymous] = useState(0);
  const [reactions, setReactions] = useState<FloatingReaction[]>([]);
  // Nível escolhido pelo host no widget: "off" bloqueia ping, desenho e reações.
  const [interactions, setInteractions] = useState<"off" | "low" | "normal">("normal");
  const nickRef = useRef(nick);
  nickRef.current = nick;
  const nextId = useRef(0);

  useEffect(() => {
    if (!transport) return;
    const hello = () => transport.send({ type: "hello", nick: nickRef.current });
    const offOpen = transport.onOpen(hello);
    // WS já pode estar aberto quando isso monta — `send` espera abrir se ainda não abriu.
    hello();
    const offMsg = transport.subscribe((msg) => {
      if (msg.event === "config") {
        setInteractions(msg.interactions === "off" || msg.interactions === "low" ? msg.interactions : "normal");
      } else if (msg.event === "presence") {
        setViewers(Array.isArray(msg.viewers) ? msg.viewers : []);
        setAnonymous(typeof msg.anonymous === "number" ? Math.max(0, msg.anonymous) : 0);
      } else if (msg.event === "reaction") {
        const id = nextId.current++;
        const item = { id, emoji: msg.emoji, nick: msg.nick, lane: Math.random() };
        setReactions((prev) => [...prev.slice(-(MAX_FLOATING_REACTIONS - 1)), item]);
        setTimeout(() => setReactions((prev) => prev.filter((r) => r.id !== id)), REACTION_LIFETIME_MS);
      }
    });
    return () => {
      offOpen();
      offMsg();
    };
  }, [transport]);

  const setNick = (value: string) => {
    const next = normalizeNick(value);
    setNickState(next);
    writeNick(next);
    transport?.send({ type: "hello", nick: next });
  };

  const react = (emoji: string) => {
    if (!nickRef.current) return;
    transport?.send({ type: "reaction", emoji });
  };

  // Coordenadas normalizadas (0–1) sobre a imagem da transmissão.
  const ping = (x: number, y: number) => {
    if (nickRef.current) transport?.send({ type: "ping", x, y });
  };
  const draw = (pts: [number, number][]) => {
    if (nickRef.current && pts.length >= 2) transport?.send({ type: "draw", pts });
  };

  return { enabled: !!transport, nick, setNick, viewers, anonymous, reactions, react, interactions, ping, draw };
}

export type RoomSocial = ReturnType<typeof useRoomSocial>;

// Formulário de apelido — aparece no lugar do recurso bloqueado e no "trocar apelido".
function NickForm({ initial, onSave, locked }: { initial: string; onSave: (nick: string) => void; locked: boolean }) {
  const [value, setValue] = useState(initial);
  const valid = normalizeNick(value).length >= 2;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (valid) onSave(value);
  };
  return (
    <form className="social-nick-form" onSubmit={submit}>
      {locked && (
        <p className="social-locked">
          <LockIcon size={14} />
          Coloque um apelido pra reagir e aparecer na lista de quem assiste.
        </p>
      )}
      <div className="social-nick-row">
        <input
          className="social-nick-input"
          type="text"
          placeholder="Seu apelido"
          value={value}
          maxLength={NICK_MAX_LENGTH}
          onChange={(e) => setValue(e.target.value)}
          aria-label="Apelido"
        />
        <button className="social-nick-save" type="submit" disabled={!valid}>
          Salvar
        </button>
      </div>
      <span className="ctrl-popover-hint">Fica lembrado neste navegador.</span>
    </form>
  );
}

export function ReactionsControl({ social }: { social: RoomSocial }) {
  const [editing, setEditing] = useState(false);
  const locked = !social.nick;
  if (social.interactions === "off" && !locked) {
    return (
      <div className="ctrl-group">
        <span className="ctrl-btn ctrl-btn-static" title="O host desligou as reações">
          <SmileIcon size={18} />
          <span className="ctrl-btn-lock" aria-hidden="true" />
        </span>
      </div>
    );
  }
  return (
    <div className="ctrl-group">
      <button className="ctrl-btn" aria-label="Reações" title={locked ? "Reações (precisa de apelido)" : "Reações"}>
        <SmileIcon size={18} />
        {locked && <span className="ctrl-btn-lock" aria-hidden="true" />}
      </button>
      <div className="ctrl-popover social-popover">
        {locked || editing ? (
          <NickForm
            initial={social.nick}
            locked={locked}
            onSave={(nick) => {
              social.setNick(nick);
              setEditing(false);
            }}
          />
        ) : (
          <>
            <div className="social-emojis">
              {REACTION_EMOJIS.map((emoji) => (
                <button key={emoji} className="social-emoji" onClick={() => social.react(emoji)} aria-label={`Reagir ${emoji}`}>
                  {emoji}
                </button>
              ))}
            </div>
            <span className="ctrl-popover-hint">
              Como <strong>{social.nick}</strong> ·{" "}
              <button className="social-link" onClick={() => setEditing(true)}>
                trocar
              </button>
            </span>
          </>
        )}
      </div>
    </div>
  );
}

export function ViewersControl({ social, viewerCount }: { social: RoomSocial; viewerCount: number | null }) {
  const total = viewerCount ?? social.viewers.length + social.anonymous;
  return (
    <div className="ctrl-group">
      <button className="ctrl-btn ctrl-btn-count" aria-label="Quem está assistindo" title="Quem está assistindo">
        <UsersIcon size={17} />
        <span className="ctrl-count">{total}</span>
      </button>
      <div className="ctrl-popover social-popover">
        <span className="ctrl-popover-title">Assistindo agora</span>
        {social.viewers.length === 0 ? (
          <span className="ctrl-popover-hint">Ninguém com apelido ainda.</span>
        ) : (
          <ul className="social-viewer-list">
            {social.viewers.map((name, i) => (
              <li key={`${name}-${i}`} className={name === social.nick ? "social-viewer-me" : undefined}>
                {name}
                {name === social.nick && <span> (você)</span>}
              </li>
            ))}
          </ul>
        )}
        {social.anonymous > 0 && (
          <span className="ctrl-popover-hint">
            + {social.anonymous} sem apelido
          </span>
        )}
      </div>
    </div>
  );
}

export function FloatingReactions({ reactions }: { reactions: FloatingReaction[] }) {
  return (
    <div className="floating-reactions" aria-hidden="true">
      {reactions.map((r) => (
        <span key={r.id} className="floating-reaction" style={{ right: `${4 + r.lane * 14}%` }}>
          <span className="floating-reaction-emoji">{r.emoji}</span>
          <span className="floating-reaction-nick">{r.nick}</span>
        </span>
      ))}
    </div>
  );
}

// ---- Ping e desenho na tela do host -----------------------------------------------------------
// Aparece na tela do host por um overlay — e, como o overlay fica na tela capturada, na transmissão
// também (tirar da captura não funcionou no Windows testado). Aqui o espectador vê o eco local.

export type PointerTool = "none" | "ping" | "draw";
const ECHO_PING_MS = 1200;
const ECHO_DRAW_MS = 3000;
const DRAW_MIN_STEP = 0.004;
const DRAW_MAX_POINTS = 200;

export function PointerControl({
  social,
  tool,
  onToolChange,
}: {
  social: RoomSocial;
  tool: PointerTool;
  onToolChange: (t: PointerTool) => void;
}) {
  const [editing, setEditing] = useState(false);
  const noNick = !social.nick;
  const hostOff = social.interactions === "off";
  return (
    <div className="ctrl-group">
      <button
        className={`ctrl-btn ${tool !== "none" ? "ctrl-btn-active" : ""}`}
        aria-label="Ping e desenho"
        title={noNick ? "Ping e desenho (precisa de apelido)" : hostOff ? "O host desligou as interações" : "Ping e desenho na tela do host"}
        onClick={() => {
          if (!noNick && !hostOff) onToolChange(tool === "none" ? "ping" : "none");
        }}
      >
        <PingIcon size={18} />
        {(noNick || hostOff) && <span className="ctrl-btn-lock" aria-hidden="true" />}
      </button>
      <div className="ctrl-popover social-popover">
        {noNick || editing ? (
          <NickForm
            initial={social.nick}
            locked={noNick}
            onSave={(n) => {
              social.setNick(n);
              setEditing(false);
            }}
          />
        ) : hostOff ? (
          <p className="social-locked">
            <LockIcon size={14} />
            O host desligou ping, desenho e reações nesta transmissão.
          </p>
        ) : (
          <>
            <span className="ctrl-popover-title">Na tela do host</span>
            <div className="social-tools">
              {(["ping", "draw"] as const).map((t) => (
                <button
                  key={t}
                  className={`ctrl-menu-option ${tool === t ? "ctrl-menu-option-active" : ""}`}
                  onClick={() => onToolChange(tool === t ? "none" : t)}
                >
                  {t === "ping" ? "Ping (clique)" : "Desenhar (arraste)"}
                </button>
              ))}
            </div>
            <span className="ctrl-popover-hint">
              Aparece na tela do host e na transmissão.{social.interactions === "low" ? " Limitado pelo host: 1 ping a cada 3s." : ""} Alt+clique dá ping a
              qualquer momento.
            </span>
          </>
        )}
      </div>
    </div>
  );
}

interface Echo {
  id: number;
  kind: "ping" | "draw";
  x: number;
  y: number;
  pts?: [number, number][];
}

// Área clicável alinhada à IMAGEM do vídeo (object-fit: contain deixa faixas pretas) — as
// coordenadas enviadas são relativas ao quadro transmitido, igual ao que o host vê.
export function PointerLayer({
  social,
  tool,
  videoRef,
}: {
  social: RoomSocial;
  tool: PointerTool;
  videoRef: RefObject<HTMLVideoElement | null>;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  const [echoes, setEchoes] = useState<Echo[]>([]);
  const [live, setLive] = useState<[number, number][] | null>(null);
  const stroke = useRef<[number, number][] | null>(null);
  const nextId = useRef(0);
  const active = social.enabled && !!social.nick && social.interactions !== "off";

  const frameRect = () => {
    const v = videoRef.current;
    if (!v || !v.videoWidth) return null;
    const r = v.getBoundingClientRect();
    const scale = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
    const w = v.videoWidth * scale;
    const h = v.videoHeight * scale;
    return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, w, h };
  };
  const toVideo = (clientX: number, clientY: number): [number, number] | null => {
    const f = frameRect();
    if (!f) return null;
    const x = (clientX - f.left) / f.w;
    const y = (clientY - f.top) / f.h;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return [x, y];
  };
  const toLayer = ([x, y]: [number, number]): [number, number] => {
    const f = frameRect();
    const layer = layerRef.current;
    if (!f || !layer) return [0, 0];
    const lr = layer.getBoundingClientRect();
    return [f.left - lr.left + x * f.w, f.top - lr.top + y * f.h];
  };
  const addEcho = (e: Omit<Echo, "id">, ms: number) => {
    const id = nextId.current++;
    setEchoes((prev) => [...prev.slice(-20), { ...e, id }]);
    setTimeout(() => setEchoes((prev) => prev.filter((x) => x.id !== id)), ms);
  };
  const sendPing = (p: [number, number]) => {
    social.ping(p[0], p[1]);
    addEcho({ kind: "ping", x: p[0], y: p[1] }, ECHO_PING_MS);
  };

  // Alt+clique no vídeo = ping mesmo sem ferramenta ativa.
  const altRef = useRef({ active, tool, sendPing, toVideo });
  altRef.current = { active, tool, sendPing, toVideo };
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const a = altRef.current;
      if (!e.altKey || !a.active || a.tool !== "none") return;
      const p = a.toVideo(e.clientX, e.clientY);
      if (!p) return;
      e.preventDefault();
      a.sendPing(p);
    };
    const v = videoRef.current;
    v?.addEventListener("pointerdown", onDown);
    return () => v?.removeEventListener("pointerdown", onDown);
  }, [videoRef]);

  const capturing = active && tool !== "none";
  return (
    <div
      ref={layerRef}
      className={`pointer-layer ${capturing ? "pointer-layer-active" : ""} ${capturing && tool === "draw" ? "pointer-layer-draw" : ""}`}
      onPointerDown={(e) => {
        if (!capturing) return;
        const p = toVideo(e.clientX, e.clientY);
        if (!p) return;
        if (tool === "ping") {
          sendPing(p);
          return;
        }
        e.currentTarget.setPointerCapture(e.pointerId);
        stroke.current = [p];
        setLive([p]);
      }}
      onPointerMove={(e) => {
        const s = stroke.current;
        if (!s || s.length >= DRAW_MAX_POINTS) return;
        const p = toVideo(e.clientX, e.clientY);
        if (!p) return;
        const last = s[s.length - 1];
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) < DRAW_MIN_STEP) return;
        s.push(p);
        setLive([...s]);
      }}
      onPointerUp={() => {
        const s = stroke.current;
        stroke.current = null;
        setLive(null);
        if (s && s.length >= 2) {
          social.draw(s);
          addEcho({ kind: "draw", x: 0, y: 0, pts: s }, ECHO_DRAW_MS);
        }
      }}
    >
      <svg className="pointer-svg">
        {echoes
          .filter((e) => e.kind === "draw" && e.pts)
          .map((e) => (
            <polyline
              key={e.id}
              className="pointer-stroke pointer-stroke-fade"
              points={e.pts!.map((p) => toLayer(p).join(",")).join(" ")}
            />
          ))}
        {live && <polyline className="pointer-stroke" points={live.map((p) => toLayer(p).join(",")).join(" ")} />}
      </svg>
      {echoes
        .filter((e) => e.kind === "ping")
        .map((e) => {
          const [x, y] = toLayer([e.x, e.y]);
          return <span key={e.id} className="pointer-ping" style={{ left: x, top: y }} />;
        })}
    </div>
  );
}
