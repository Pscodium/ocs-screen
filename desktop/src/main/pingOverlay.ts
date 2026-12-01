import { BrowserWindow, screen, type Rectangle } from "electron";

// Overlay de pings/desenhos dos espectadores NA TELA DO HOST: janela transparente, sempre no topo,
// que não recebe clique nem foco. Tenta ficar fora da captura (WDA_EXCLUDEFROMCAPTURE), mas em teste
// (Windows 11 26200, 2026-12) o Windows NÃO escondeu a janela nem da captura DXGI nem do BitBlt — na
// prática os pings aparecem na transmissão também. O host controla (normal/limitado/bloqueado).
// Fica por cima do monitor capturado ou da janela capturada (acompanha ela enquanto há efeito).

export type PingOverlayEvent =
  | { kind: "ping"; nick: string; x: number; y: number }
  | { kind: "draw"; nick: string; pts: [number, number][] };

// Retângulo da fonte capturada em pixels físicos (DXGI/DWM) — null = sem fonte (não mostra nada).
export type SourceRectProvider = () => Rectangle | null;

// Tentativa de tirar o overlay da captura via addon (WDA_EXCLUDEFROMCAPTURE no HWND raiz). Ver nota
// no topo: não garante nada — só registra o resultado.
let excludeFromCapture: ((hwnd: number) => number) | null = null;
export function setPingOverlayCaptureExcluder(fn: ((hwnd: number) => number) | null): void {
  excludeFromCapture = fn;
}

const IDLE_HIDE_MS = 11_000; // maior que a vida do traço mais longo
const FOLLOW_MS = 250;

// Página do overlay: um canvas que desenha os efeitos recebidos via `window.addFx`. Inline (data:
// URL) — sem preload, sem Node: só recebe chamadas do main por executeJavaScript.
const OVERLAY_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden}canvas{width:100%;height:100%;display:block}
</style></head><body><canvas id="c"></canvas><script>
const PALETTE=["#5865f2","#f0b232","#23a55a","#eb459e","#00a8fc","#f23f43","#9b84ee","#e67e22"];
const colorOf=(n)=>{let h=0;for(const ch of n)h=(h*31+ch.codePointAt(0))>>>0;return PALETTE[h%PALETTE.length]};
const PING_MS=1600,DRAW_MS=3000,FADE_MS=600;
const c=document.getElementById("c"),g=c.getContext("2d");const fx=[];let raf=0;
function size(){const d=devicePixelRatio||1;c.width=innerWidth*d;c.height=innerHeight*d}
addEventListener("resize",size);size();
window.addFx=(e)=>{e.t0=performance.now();e.color=colorOf(e.nick);fx.push(e);if(fx.length>60)fx.shift();if(!raf)raf=requestAnimationFrame(tick)};
function label(x,y,n,col,u){g.font="600 "+(12*u)+"px Segoe UI,system-ui,sans-serif";const w=g.measureText(n).width,p=6*u;
g.fillStyle="rgba(0,0,0,.7)";g.beginPath();g.roundRect(x+12*u,y-24*u,w+p*2,18*u,9*u);g.fill();
g.fillStyle="#fff";g.fillText(n,x+12*u+p,y-11*u)}
function tick(){raf=0;const W=c.width,H=c.height,now=performance.now(),u=(devicePixelRatio||1)*Math.max(1,Math.min(W,H)/1080);
g.clearRect(0,0,W,H);
for(const e of fx){if(e.kind==="ping"){const t=(now-e.t0)/PING_MS;if(t>=1){e.done=1;continue}const x=e.x*W,y=e.y*H;
for(let k=0;k<2;k++){const tt=Math.max(0,t-k*.18);g.strokeStyle=e.color;g.globalAlpha=(1-tt)*.95;g.lineWidth=3*u;g.beginPath();g.arc(x,y,(10+tt*40)*u,0,7);g.stroke()}
g.globalAlpha=Math.min(1,(1-t)*2);g.fillStyle=e.color;g.beginPath();g.arc(x,y,6*u,0,7);g.fill();label(x,y,e.nick,e.color,u);g.globalAlpha=1}
else{const a=now-e.t0;if(a>DRAW_MS){e.done=1;continue}g.globalAlpha=a<DRAW_MS-FADE_MS?1:Math.max(0,(DRAW_MS-a)/FADE_MS);
g.strokeStyle=e.color;g.lineWidth=4*u;g.lineCap="round";g.lineJoin="round";g.beginPath();
e.pts.forEach((p,i)=>i?g.lineTo(p[0]*W,p[1]*H):g.moveTo(p[0]*W,p[1]*H));g.stroke();
const l=e.pts[e.pts.length-1];label(l[0]*W,l[1]*H,e.nick,e.color,u);g.globalAlpha=1}}
for(let i=fx.length-1;i>=0;i--)if(fx[i].done)fx.splice(i,1);
if(fx.length)raf=requestAnimationFrame(tick)}
</script></body></html>`;

let win: BrowserWindow | null = null;
let ready: Promise<void> | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;
let followTimer: ReturnType<typeof setInterval> | null = null;
let lastBounds = "";

function ensureWindow(): Promise<void> {
  if (win && !win.isDestroyed() && ready) return ready;
  win = new BrowserWindow({
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.setAlwaysOnTop(true, "screen-saver");
  win.setIgnoreMouseEvents(true);
  // Fora da captura (DXGI e WGC) — senão os pings iriam pra transmissão.
  win.setContentProtection(true);
  const handle = win.getNativeWindowHandle();
  const affinity = excludeFromCapture ? excludeFromCapture(handle.length >= 8 ? Number(handle.readBigUInt64LE(0)) : handle.readUInt32LE(0)) : -1;
  console.log(`[ping-overlay] affinity=${affinity}`);
  win.on("closed", () => {
    win = null;
    ready = null;
  });
  ready = win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(OVERLAY_HTML)}`).then(() => undefined);
  return ready;
}

function placeOver(rect: Rectangle): void {
  if (!win || win.isDestroyed()) return;
  const dip = screen.screenToDipRect(null, rect);
  const key = `${dip.x},${dip.y},${dip.width},${dip.height}`;
  if (key === lastBounds) return;
  lastBounds = key;
  win.setBounds(dip);
}

export async function showPingEffect(event: PingOverlayEvent, sourceRect: SourceRectProvider): Promise<void> {
  const rect = sourceRect();
  if (!rect) return;
  await ensureWindow();
  if (!win || win.isDestroyed()) return;
  placeOver(rect);
  if (!win.isVisible()) win.showInactive();
  void win.webContents.executeJavaScript(`window.addFx(${JSON.stringify(event)})`).catch(() => {});

  // Janela capturada pode mexer — acompanha enquanto há efeito na tela.
  if (!followTimer) {
    followTimer = setInterval(() => {
      const r = sourceRect();
      if (r) placeOver(r);
    }, FOLLOW_MS);
  }
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = setTimeout(hidePingOverlay, IDLE_HIDE_MS);
}

export function hidePingOverlay(): void {
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = null;
  if (followTimer) clearInterval(followTimer);
  followTimer = null;
  if (win && !win.isDestroyed()) win.hide();
}

export function destroyPingOverlay(): void {
  hidePingOverlay();
  if (win && !win.isDestroyed()) win.destroy();
  win = null;
  ready = null;
  lastBounds = "";
}
