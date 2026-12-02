import { useCallback, useEffect, useState } from "react";
import type { ClipFile } from "../../../preload/clipTypes";
import { ClipEditor } from "./ClipEditor";
import { ArrowLeftIcon, FilmIcon, PlayIcon } from "./Icons";

interface Props {
  // Caminhos salvos nesta transmissão (atalho + cortes feitos daqui), mais novo por último.
  sessionPaths: string[];
  onClose: () => void;
}

// Clipes da transmissão atual, abertos pelo widget ao vivo sem encerrar nada — mesmo esquema do
// SourcePicker: sobrepõe o widget e expande a janela (setPickerMode) enquanto aberto.
export function LiveClipsPanel({ sessionPaths, onClose }: Props) {
  const [clips, setClips] = useState<ClipFile[] | null>(null);
  const [editing, setEditing] = useState<ClipFile | null>(null);

  useEffect(() => {
    window.screenshare.window.setPickerMode(true);
    return () => window.screenshare.window.setPickerMode(false);
  }, []);

  const refresh = useCallback(() => {
    const wanted = new Set(sessionPaths);
    window.screenshare.clip
      .list()
      .then((all) => setClips(all.filter((c) => wanted.has(c.path))))
      .catch(() => setClips([]));
  }, [sessionPaths]);

  useEffect(refresh, [refresh]);

  return (
    <div className="picker-overlay live-clips-overlay">
      {editing ? (
        <div className="live-clips-editor">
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
        </div>
      ) : (
        <>
          <div className="picker-header">
            <button className="picker-back" onClick={onClose}>
              <ArrowLeftIcon size={14} />
              Voltar
            </button>
            <span className="live-clips-title">
              Clipes desta transmissão
              {clips && clips.length > 0 && <span className="count-pill">{clips.length}</span>}
            </span>
          </div>
          <div className="live-clips-body">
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
                <p className="empty-state-title">Nenhum clipe desta transmissão na pasta.</p>
              </div>
            ) : (
              <div className="room-grid">
                {clips.map((clip) => (
                  <div key={clip.path} className="clip-card">
                    <button className="clip-card-thumb" onClick={() => setEditing(clip)} title="Abrir no editor">
                      {clip.thumbnail ? <img src={clip.thumbnail} alt="" /> : <FilmIcon size={28} />}
                      <span className="clip-card-play">
                        <PlayIcon size={18} />
                      </span>
                    </button>
                    <div className="clip-card-info">
                      <span className="clip-card-name" title={clip.name}>
                        {clip.name.replace(/\.mp4$/i, "")}
                      </span>
                      <span className="clip-card-meta">
                        {new Date(clip.modifiedMs).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
