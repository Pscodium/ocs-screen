import { useEffect, useState } from "react";
import { TitleBar } from "./components/TitleBar";
import { UpdateModal } from "./components/UpdateModal";
import { UpdateButton } from "./components/UpdateButton";
import { BroadcastIcon, EyeIcon, FilmIcon } from "./components/Icons";
import { playClipSavedSound } from "./utils/sounds";
import { HomePage, type HomeTab } from "./pages/HomePage";
import { useBroadcast } from "./hooks/useBroadcast";
import { useWidgetWindow } from "./hooks/useWidgetWindow";
import { useAppUpdater } from "./hooks/useAppUpdater";
import { useActiveRooms } from "./hooks/useActiveRooms";

export function App() {
  const broadcast = useBroadcast();
  const isLive = broadcast.state === "live";
  useWidgetWindow(isLive);
  const updater = useAppUpdater();
  const [tab, setTab] = useState<HomeTab>("share");
  const rooms = useActiveRooms(!isLive, tab === "watch");
  const roomCount = rooms.rooms?.length ?? 0;
  // Aba "Clipes" só pra quem ligou o recurso experimental.
  const [clipsEnabled, setClipsEnabled] = useState(false);
  // Clipes novos (atalho) ainda não vistos — marcador na aba "Clipes" e tag "Novo" nos cards.
  // Conta desde que o app abriu, não pela pasta; zera ao sair da aba depois de ver.
  const [newClips, setNewClips] = useState<string[]>([]);
  useEffect(() => {
    window.screenshare.clip.getStatus().then((st) => setClipsEnabled(st.settings.enabled)).catch(() => {});
    const offStatus = window.screenshare.clip.onStatus((st) => setClipsEnabled(st.settings.enabled));
    const offSaved = window.screenshare.clip.onSaved((path, kind) => {
      if (kind !== "capture") return;
      playClipSavedSound();
      setNewClips((prev) => (prev.includes(path) ? prev : [...prev, path]));
    });
    return () => {
      offStatus();
      offSaved();
    };
  }, []);
  useEffect(() => {
    if (!clipsEnabled && tab === "clips") setTab("share");
  }, [clipsEnabled, tab]);
  const changeTab = (next: HomeTab) => {
    if (tab === "clips" && next !== "clips") setNewClips([]);
    setTab(next);
  };
  const unseenClips = tab === "clips" ? 0 : newClips.length;

  useEffect(() => {
    window.screenshare.tray.setStatus(isLive, broadcast.info?.viewerCount ?? 0, broadcast.info?.viewerUrl ?? null);
  }, [isLive, broadcast.info?.viewerCount, broadcast.info?.viewerUrl]);

  const stopBroadcast = broadcast.stop;
  useEffect(() => window.screenshare.tray.onStop(() => void stopBroadcast()), [stopBroadcast]);

  return (
    <div className={`app-shell ${isLive ? "app-shell-widget" : ""}`}>
      <TitleBar compact={isLive} actions={!isLive && <UpdateButton updater={updater} />}>
        {!isLive && (
          <div className="nav-tabs" role="tablist">
            <button
              role="tab"
              aria-selected={tab === "share"}
              className={`nav-tab ${tab === "share" ? "nav-tab-active" : ""}`}
              onClick={() => changeTab("share")}
            >
              <BroadcastIcon size={15} />
              Transmitir
            </button>
            <button
              role="tab"
              aria-selected={tab === "watch"}
              className={`nav-tab ${tab === "watch" ? "nav-tab-active" : ""}`}
              onClick={() => changeTab("watch")}
            >
              <EyeIcon size={15} />
              Ao vivo agora
              {roomCount > 0 && <span className="nav-tab-count">{roomCount}</span>}
            </button>
            {clipsEnabled && (
              <button
                role="tab"
                aria-selected={tab === "clips"}
                className={`nav-tab ${tab === "clips" ? "nav-tab-active" : ""}`}
                onClick={() => changeTab("clips")}
              >
                <FilmIcon size={15} />
                Clipes
                {unseenClips > 0 && (
                  <span key={unseenClips} className="nav-tab-count nav-tab-count-new" title="Clipes novos">
                    {unseenClips > 99 ? "99+" : unseenClips}
                  </span>
                )}
              </button>
            )}
          </div>
        )}
      </TitleBar>
      <div className="app-content">
        <HomePage broadcast={broadcast} rooms={rooms} tab={tab} onTabChange={changeTab} newClips={newClips} suspended={updater.visible} />
      </div>
      {!isLive && <UpdateModal updater={updater} />}
      {/* Só builda em dev (import.meta.env.DEV) — não vaza pro instalador de produção. Sem isso,
          testar o modal de atualização exigia publicar uma versão de verdade no GitHub toda vez. */}
      {import.meta.env.DEV && !isLive && !updater.visible && (
        <button className="debug-update-btn" onClick={updater.simulate} title="Simular tela de atualização">
          🐞 update
        </button>
      )}
    </div>
  );
}
