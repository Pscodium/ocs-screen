import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { onHostHealth } from "./roomHealth.js";
import { cancelRoomCleanup, scheduleRoomCleanup } from "./rooms.js";

// Sinalização do transporte nativo via WebSocket, multi-espectador (ver
// docs/NATIVE_CAPTURE.md Fase 4 — SFU do projeto: 1 sessão `TransportCore` por espectador, mesmo
// frame codificado mandado pra todas). Backend só faz relay (sem entender SDP/ICE de verdade),
// mas PRECISA rotear cada mensagem pro espectador certo — por isso, diferente do V1 (1 offer só
// pra sala), cada espectador tem seu próprio `viewerId` (gerado aqui, na conexão) e toda
// mensagem carrega esse id.
//
// Fluxo: espectador conecta → backend gera `viewerId`, avisa o host (`viewer-joined`) → host cria
// uma sessão NOVA (`transportCreateSession(viewerId, ...)`) e manda um offer PRÓPRIO pra esse
// espectador (`{type:"offer", viewerId, ...}`) → backend roteia pro espectador certo. Espectador
// nunca precisa saber o próprio `viewerId` (o backend estampa sozinho nas mensagens que o
// espectador manda, antes de repassar pro host).

export type NativeWsRole = "host" | "viewer";

interface RoomState {
  host: WebSocket | null;
  viewers: Map<string, WebSocket>;
  // Camada social (apelido, reações) — só espectadores que se apresentaram com apelido.
  nicks: Map<string, string>;
  lastReactionAt: Map<string, number>;
  // Ping/desenho na tela do host: nível escolhido pelo host e histórico recente por espectador.
  interactions: InteractionLevel;
  recentPointers: Map<string, number[]>;
}

// Host escolhe no widget: "off" bloqueia ping, desenho E reações; "low"/"normal" mudam o limite.
export type InteractionLevel = "off" | "low" | "normal";
const POINTER_LIMITS: Record<Exclude<InteractionLevel, "off">, { count: number; windowMs: number }> = {
  normal: { count: 3, windowMs: 2000 },
  low: { count: 1, windowMs: 3000 },
};
const MAX_STROKE_POINTS = 200;

function isUnit(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
}

function allowPointer(state: RoomState, viewerId: string): boolean {
  if (state.interactions === "off") return false;
  const { count, windowMs } = POINTER_LIMITS[state.interactions];
  const now = Date.now();
  const recent = (state.recentPointers.get(viewerId) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= count) return false;
  recent.push(now);
  state.recentPointers.set(viewerId, recent);
  return true;
}

function configPayload(state: RoomState) {
  return { type: "social", event: "config", interactions: state.interactions };
}

// ---- Camada social -----------------------------------------------------------------------------
// Espectador manda `{type:"hello", nick}` e `{type:"reaction", emoji}` pelo mesmo WS da sinalização.
// O backend trata essas mensagens aqui (NÃO repassa ao host como mensagem de sinalização) e espalha
// pra sala inteira (host + espectadores) como `{type:"social", event, ...}`. Apelido não é login:
// qualquer um digita qualquer nome — serve pra recursos de diversão, nunca pra autorização.
const NICK_MAX_LENGTH = 24;
export const REACTION_EMOJIS = ["❤️", "😂", "🔥", "👏", "😮", "👍"] as const;
const REACTION_MIN_INTERVAL_MS = 350;

function sanitizeNick(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // Sem caracteres de controle/quebras; espaços colapsados.
  const nick = value.replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim().slice(0, NICK_MAX_LENGTH);
  return nick.length >= 2 ? nick : null;
}

function presencePayload(state: RoomState) {
  return {
    type: "social",
    event: "presence",
    viewers: [...state.nicks.values()].sort((a, b) => a.localeCompare(b)),
    anonymous: state.viewers.size - state.nicks.size,
  };
}

function broadcastSocial(state: RoomState, payload: unknown): void {
  const json = JSON.stringify(payload);
  if (state.host?.readyState === state.host?.OPEN) state.host?.send(json);
  for (const socket of state.viewers.values()) if (socket.readyState === socket.OPEN) socket.send(json);
}

// true = mensagem social tratada aqui (não repassar ao host).
function handleSocialMessage(state: RoomState, viewerId: string, msg: Record<string, unknown>): boolean {
  if (msg.type === "hello") {
    const nick = sanitizeNick(msg.nick);
    if (nick) state.nicks.set(viewerId, nick);
    else state.nicks.delete(viewerId);
    broadcastSocial(state, presencePayload(state));
    return true;
  }
  if (msg.type === "ping" || msg.type === "draw") {
    // Só pro HOST (overlay na tela dele, fora da captura) — espectadores não veem pings dos outros.
    const nick = state.nicks.get(viewerId);
    if (!nick || !allowPointer(state, viewerId)) return true;
    if (msg.type === "ping") {
      if (!isUnit(msg.x) || !isUnit(msg.y)) return true;
      if (state.host) sendJson(state.host, { type: "social", event: "ping", nick, x: msg.x, y: msg.y });
    } else {
      if (!Array.isArray(msg.pts)) return true;
      const pts = (msg.pts as unknown[])
        .slice(0, MAX_STROKE_POINTS)
        .filter((p): p is [number, number] => Array.isArray(p) && isUnit(p[0]) && isUnit(p[1]))
        .map(([x, y]) => [Math.round(x * 1e4) / 1e4, Math.round(y * 1e4) / 1e4]);
      if (pts.length < 2) return true;
      if (state.host) sendJson(state.host, { type: "social", event: "draw", nick, pts });
    }
    return true;
  }
  if (msg.type === "reaction") {
    if (state.interactions === "off") return true;
    const nick = state.nicks.get(viewerId);
    const emoji = REACTION_EMOJIS.find((e) => e === msg.emoji);
    if (!nick || !emoji) return true;
    const now = Date.now();
    if (now - (state.lastReactionAt.get(viewerId) ?? 0) < REACTION_MIN_INTERVAL_MS) return true;
    state.lastReactionAt.set(viewerId, now);
    broadcastSocial(state, { type: "social", event: "reaction", nick, emoji });
    return true;
  }
  return false;
}

// Código de fechamento "sala encerrada pelo servidor" (sala travada / encerrada pelo painel).
// Cliente novo para de reconectar e mostra o motivo; cliente antigo só vê o socket cair.
export const ROOM_CLOSED_CODE = 4410;

const rooms = new Map<string, RoomState>();

function getOrCreate(roomId: string): RoomState {
  let state = rooms.get(roomId);
  if (!state) {
    state = { host: null, viewers: new Map(), nicks: new Map(), lastReactionAt: new Map(), interactions: "normal", recentPointers: new Map() };
    rooms.set(roomId, state);
  }
  return state;
}

function sendJson(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
}

export function registerHostSocket(roomId: string, socket: WebSocket): void {
  const state = getOrCreate(roomId);
  // Substitui host anterior (app reaberto, reconexão) — fecha o antigo se ainda tiver vivo.
  if (state.host && state.host !== socket && state.host.readyState === state.host.OPEN) {
    state.host.close();
  }
  state.host = socket;
  // Host de verdade presente agora — cancela qualquer destruição pendente da sala (agendada na
  // criação, pra cobrir o caso de o host nunca aparecer, ou no "close" anterior, pra cobrir o
  // caso de o host ter caído e voltado). Ver comentário em `rooms.ts::createRoom`.
  cancelRoomCleanup(roomId);

  // Espectadores PERSISTEM entre reconexões de host (diferente do V1, onde qualquer troca de
  // conexão do host matava a sala inteira) — avisa de cada um já conectado pra esse host novo
  // criar sessão e negociar de novo com eles.
  for (const viewerId of state.viewers.keys()) {
    sendJson(socket, { type: "viewer-joined", viewerId });
  }
  sendJson(socket, presencePayload(state));
  sendJson(socket, configPayload(state));

  socket.on("close", () => {
    if (state.host === socket) {
      state.host = null;
      // Host sumiu (crash, queda de rede sem voltar) — agenda a destruição da sala pra não ficar
      // "ativa" pra sempre sem transmissão real nenhuma por trás. O host já tenta reconectar
      // sozinho com backoff (main/index.ts, teto 10s) bem antes do TTL (5min por padrão,
      // `ROOM_EMPTY_TTL_SECONDS`) — reconexão de verdade cancela isso de novo lá em cima.
      scheduleRoomCleanup(roomId);
    }
  });

  // Sem isso, um erro de socket (reset de conexão, timeout, F5 repetido no espectador causando
  // aborts em sequência etc.) é um evento "error" sem listener — `ws`/Node relança como exceção
  // não tratada e derruba o PROCESSO INTEIRO do backend, matando toda transmissão ativa na
  // instância, não só a sessão desse espectador. `close` já é emitido em seguida de qualquer
  // forma (reconexão do host já trata isso), então aqui só precisa existir pra não deixar o erro
  // sem dono.
  socket.on("error", (err) => {
    console.warn(`[nativeWsRelay] erro no socket do host (sala ${roomId}):`, err);
  });

  // Mensagens do host (offer/ice) já vêm com `viewerId` — repassa cru pro espectador certo, sem
  // reserializar (o host é quem decide o conteúdo, backend só roteia pela chave).
  socket.on("message", (data) => {
    let msg: { viewerId?: string; type?: string; acquired?: unknown; encoded?: unknown; sendOk?: unknown; viewers?: unknown };
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    // Heartbeat de saúde do host (app ≥ 1.5.3) — ver roomHealth.ts. Só esse socket (já validado pelo
    // segredo do host) fala por ele; não é repassado a ninguém.
    // Host trocou o nível de interação (widget, app ≥ 1.7.0).
    if (msg.type === "social-config") {
      const level = (msg as { interactions?: unknown }).interactions;
      if (level === "off" || level === "low" || level === "normal") {
        state.interactions = level;
        broadcastSocial(state, configPayload(state));
      }
      return;
    }
    if (msg.type === "host-health") {
      const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
      onHostHealth(roomId, { acquired: n(msg.acquired), encoded: n(msg.encoded), sendOk: n(msg.sendOk), viewers: n(msg.viewers) });
      return;
    }
    if (!msg.viewerId) return;
    const viewerSocket = state.viewers.get(msg.viewerId);
    if (viewerSocket && viewerSocket.readyState === viewerSocket.OPEN) {
      viewerSocket.send(data.toString());
    }
  });
}

// Retorna o `viewerId` gerado — a rota chama isso só pra logging/depuração, o espectador em si
// nunca recebe nem precisa desse valor.
export function registerViewerSocket(roomId: string, socket: WebSocket): string {
  const state = getOrCreate(roomId);
  const viewerId = randomUUID();
  state.viewers.set(viewerId, socket);

  if (state.host) sendJson(state.host, { type: "viewer-joined", viewerId });
  broadcastSocial(state, presencePayload(state));
  sendJson(socket, configPayload(state));

  socket.on("close", () => {
    state.viewers.delete(viewerId);
    state.nicks.delete(viewerId);
    state.lastReactionAt.delete(viewerId);
    state.recentPointers.delete(viewerId);
    if (state.host) sendJson(state.host, { type: "viewer-left", viewerId });
    broadcastSocial(state, presencePayload(state));
  });

  // Caso principal que motivou isso: espectador com carregamento lento apertando F5 repetido —
  // cada tentativa nova pode abortar a anterior com reset de conexão. Sem listener de "error"
  // aqui, isso derrubava o processo do backend inteiro (ver comentário equivalente em
  // `registerHostSocket` acima).
  socket.on("error", (err) => {
    console.warn(`[nativeWsRelay] erro no socket do espectador ${viewerId} (sala ${roomId}):`, err);
  });

  // Mensagens do espectador (answer/ice) NÃO carregam `viewerId` (ele não sabe o próprio id) —
  // o backend estampa antes de repassar pro host, que precisa saber de qual sessão é cada uma.
  socket.on("message", (data) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (handleSocialMessage(state, viewerId, msg)) return;
    if (!state.host || state.host.readyState !== state.host.OPEN) return;
    msg.viewerId = viewerId;
    state.host.send(JSON.stringify(msg));
  });

  return viewerId;
}

export function getNativeViewerCount(roomId: string): number {
  return rooms.get(roomId)?.viewers.size ?? 0;
}

// Chamado junto com `deleteRoom` (mesmo ciclo de vida da sala) — fecha os sockets que sobrarem.
export function cleanupNativeSockets(roomId: string, closeCode?: number, closeReason?: string): void {
  const state = rooms.get(roomId);
  if (!state) return;
  state.host?.close(closeCode, closeReason);
  for (const socket of state.viewers.values()) socket.close(closeCode, closeReason);
  rooms.delete(roomId);
}


export function isHostConnected(roomId: string): boolean {
  const host = rooms.get(roomId)?.host;
  return !!host && host.readyState === host.OPEN;
}
