import { useCallback, useEffect, useState } from "react";
import type { ClipFile } from "../../../preload/clipTypes";
import { ClipEditor } from "./ClipEditor";
import { FilmIcon, FolderIcon, PlayIcon, ScissorsIcon, TrashIcon } from "./Icons";

function formatSize(bytes: number): string {
  return bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

// Aba "Clipes" (recurso experimental) — clipes salvos em Vídeos\OCS Screen, mais novo primeiro.
// Clique abre o editor (ClipEditor: prévia + corte salvo como clipe novo); atualiza sozinha quando
// um clipe novo é salvo.
export function ClipsBrowser({ newClips = [] }: { newClips?: string[] }) {
  const [clips, setClips] = useState<ClipFile[] | null>(null);
  const [shortcut, setShortcut] = useState<string | null>(null);
  const [editing, setEditing] = useState<ClipFile | null>(null);

  const refresh = useCallback(() => {
    window.screenshare.clip.list().then(setClips).catch(() => setClips([]));
  }, []);

  useEffect(() => {
    refresh();
    window.screenshare.clip.getStatus().then((st) => setShortcut(st.settings.shortcut)).catch(() => {});
    return window.screenshare.clip.onSaved(refresh);
  }, [refresh]);

  const remove = async (clip: ClipFile) => {
    if (!window.confirm(`Mover "${clip.name}" pra lixeira?`)) return;
    await window.screenshare.clip.remove(clip.path);
    refresh();
  };

  if (editing) {
    return (
      <ClipEditor
        key={editing.path}
        clip={editing}
        onClose={() => {
          setEditing(null);
          refresh();
        }}
        onDeleted={() => {
          setEditing(null);
          refresh();
        }}
      />
    );
  }

  return (
    <>
      <div className="watch-head">
        <div>
          <h2 className="watch-title">
            Clipes
            {clips && clips.length > 0 && <span className="count-pill">{clips.length}</span>}
          </h2>
          <p className="watch-subtitle">
            Salvos em Vídeos\OCS Screen{shortcut ? ` — aperte ${shortcut} pra criar um.` : "."}
          </p>
        </div>
        <button className="btn-secondary clip-folder-btn" onClick={() => void window.screenshare.clip.openFolder()}>
          <FolderIcon size={14} />
          Abrir pasta
        </button>
      </div>

      {clips === null ? (
        <div className="room-grid">
          {[0, 1, 2].map((i) => (
            <div key={i} className="room-card room-card-skeleton" />
          ))}
        </div>
      ) : clips.length === 0 ? (
        <div className="empty-state empty-state-boxed">
          <span className="empty-state-icon">
            <FilmIcon size={22} />
          </span>
          <p className="empty-state-title">Nenhum clipe ainda.</p>
          <p className="empty-state-hint">Comece uma transmissão e aperte {shortcut ?? "o atalho"} pra salvar os últimos segundos.</p>
        </div>
      ) : (
        <div className="room-grid">
          {clips.map((clip) => (
            <div key={clip.path} className={`clip-card ${newClips.includes(clip.path) ? "clip-card-new" : ""}`}>
              <button className="clip-card-thumb" onClick={() => setEditing(clip)} title="Abrir no editor">
                {clip.thumbnail ? <img src={clip.thumbnail} alt="" /> : <FilmIcon size={28} />}
                {newClips.includes(clip.path) && <span className="clip-card-new-tag">Novo</span>}
                <span className="clip-card-play">
                  <PlayIcon size={18} />
                </span>
              </button>
              <div className="clip-card-info">
                <span className="clip-card-name" title={clip.name}>
                  {clip.name.replace(/\.mp4$/i, "")}
                </span>
                <span className="clip-card-meta">
                  {formatDate(clip.modifiedMs)} · {formatSize(clip.sizeBytes)}
                </span>
              </div>
              <div className="clip-card-actions">
                <button className="icon-btn" onClick={() => setEditing(clip)} title="Cortar / editar">
                  <ScissorsIcon size={15} />
                </button>
                <button className="icon-btn" onClick={() => void window.screenshare.clip.show(clip.path)} title="Mostrar na pasta">
                  <FolderIcon size={15} />
                </button>
                <button className="icon-btn" onClick={() => void remove(clip)} title="Mover pra lixeira">
                  <TrashIcon size={15} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
