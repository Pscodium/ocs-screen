import { useEffect, useState, type KeyboardEvent } from "react";
import {
  CLIP_QUALITY_PROFILES,
  clipBitrateBps,
  type ClipQuality,
  type ClipSettings as ClipSettingsData,
  type ClipStatus,
} from "../../../preload/clipTypes";

// Clipe dos últimos N segundos (EXPERIMENTAL — ver main/clipRecorder.ts). Desligado por padrão:
// grava um segundo vídeo e uma segunda mixagem de áudio o tempo todo enquanto transmite.

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph"]);

// KeyboardEvent → accelerator do Electron (ex.: "Ctrl+Alt+C"). null = só modificador / tecla sem uso.
function toAccelerator(e: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null;
  let key: string | null = null;
  if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit[0-9]$/.test(e.code)) key = e.code.slice(5);
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(e.code)) key = e.code;
  else if (/^Numpad[0-9]$/.test(e.code)) key = `num${e.code.slice(6)}`;
  else {
    const named: Record<string, string> = {
      Space: "Space", Insert: "Insert", Delete: "Delete", Home: "Home", End: "End", PageUp: "PageUp",
      PageDown: "PageDown", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
      Pause: "Pause", ScrollLock: "Scrolllock", PrintScreen: "PrintScreen",
    };
    key = named[e.code] ?? null;
  }
  if (!key) return null;
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Super");
  // Tecla solta sem modificador só faz sentido em F13-F24/Pause etc. — o resto ia roubar a digitação.
  if (mods.length === 0 && !/^F(1[3-9]|2[0-4])$/.test(key) && key !== "Pause" && key !== "Scrolllock") return null;
  return [...mods, key].join("+");
}

// Estimativa de memória do buffer — usa o bitrate real se estiver gravando, senão uma referência
// de 1080p60 (a resolução real só é conhecida com a captura no ar).
function bufferEstimateMb(status: ClipStatus): number {
  const s = status.settings;
  const bps = status.recording && status.videoBitrateBps > 0 ? status.videoBitrateBps : clipBitrateBps(s.quality, 1920, 1080, 60, 20_000_000);
  return Math.round((s.durationSec * bps) / 8 / 1e6);
}

export function ClipSettings() {
  const [status, setStatus] = useState<ClipStatus | null>(null);
  const [recordingKey, setRecordingKey] = useState(false);

  useEffect(() => {
    window.screenshare.clip.getStatus().then(setStatus).catch(() => setStatus(null));
    const off = window.screenshare.clip.onStatus(setStatus);
    // `bufferedSec` cresce sem evento — atualiza enquanto visível.
    const interval = setInterval(() => window.screenshare.clip.getStatus().then(setStatus).catch(() => {}), 1000);
    return () => {
      off();
      clearInterval(interval);
    };
  }, []);

  if (!status) return <p className="toggle-row-hint">Carregando...</p>;
  const s = status.settings;
  const update = async (patch: Partial<ClipSettingsData>) => setStatus(await window.screenshare.clip.updateSettings(patch));

  const onShortcutKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!recordingKey) return;
    e.preventDefault();
    if (e.key === "Escape") {
      setRecordingKey(false);
      return;
    }
    const accel = toAccelerator(e);
    if (!accel) return;
    setRecordingKey(false);
    void update({ shortcut: accel });
  };

  return (
    <div className="audio-apps">
      <label className="toggle-row">
        <span className="toggle-row-label">
          Clipes (experimental)
          <span className="toggle-row-hint">Salva os últimos segundos da transmissão num MP4 com um atalho.</span>
        </span>
        <span className="toggle-switch">
          <input type="checkbox" checked={s.enabled} onChange={(e) => void update({ enabled: e.target.checked })} />
          <span className="toggle-slider" />
        </span>
      </label>
      <p className="toggle-row-hint">
        Enquanto transmite, grava um segundo vídeo (encoder extra na placa de vídeo) e uma segunda mixagem de
        áudio o tempo todo, e guarda ~{bufferEstimateMb(status)} MB na memória
        {status.recording ? "" : " (referência: 1080p60)"}. Em PCs mais
        fracos ou com jogo pesado isso pode custar alguns FPS. Use por sua conta e risco.
      </p>

      {s.enabled && (
        <>
          <label className="settings-field">
            <span>Atalho</span>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setRecordingKey(true)}
              onKeyDown={onShortcutKey}
              onBlur={() => setRecordingKey(false)}
            >
              {recordingKey ? "Pressione a combinação... (Esc cancela)" : s.shortcut}
            </button>
          </label>
          <label className="settings-field">
            <span>Duração</span>
            <select value={s.durationSec} onChange={(e) => void update({ durationSec: Number(e.target.value) as ClipSettingsData["durationSec"] })}>
              <option value={15}>15 segundos</option>
              <option value={30}>30 segundos</option>
              <option value={60}>60 segundos</option>
            </select>
          </label>
          <label className="settings-field">
            <span>Qualidade do vídeo</span>
            <select value={s.quality} onChange={(e) => void update({ quality: e.target.value as ClipQuality })}>
              {(Object.keys(CLIP_QUALITY_PROFILES) as ClipQuality[]).map((q) => (
                <option key={q} value={q}>
                  {CLIP_QUALITY_PROFILES[q].label}
                </option>
              ))}
            </select>
          </label>
          <p className="toggle-row-hint">
            Alta/Máxima usam um modo de gravação do encoder (mais nitidez em movimento e texto) com bitrate pela
            resolução da tela — arquivo maior e um pouco mais de uso da placa de vídeo.
            {status.recording && status.videoBitrateBps > 0 && ` Agora: ${(status.videoBitrateBps / 1e6).toFixed(1)} Mbps.`}
          </p>
          <label className="toggle-row">
            <span className="toggle-row-label">
              Meu microfone
              <span className="toggle-row-hint">Só no clipe — os espectadores não ouvem.</span>
            </span>
            <span className="toggle-switch">
              <input type="checkbox" checked={s.includeMic} onChange={(e) => void update({ includeMic: e.target.checked })} />
              <span className="toggle-slider" />
            </span>
          </label>
          {s.includeMic && (
            <label className="toggle-row">
              <span className="toggle-row-label">
                Redução de ruído no microfone
                <span className="toggle-row-hint">Tira ventilador, teclado e chiado de fundo (RNNoise). Uso de CPU baixo.</span>
              </span>
              <span className="toggle-switch">
                <input
                  type="checkbox"
                  checked={s.micNoiseSuppression}
                  onChange={(e) => void update({ micNoiseSuppression: e.target.checked })}
                />
                <span className="toggle-slider" />
              </span>
            </label>
          )}
          <label className="toggle-row">
            <span className="toggle-row-label">
              Som do PC (com Discord)
              <span className="toggle-row-hint">Inclui a call, que fica de fora da transmissão.</span>
            </span>
            <span className="toggle-switch">
              <input type="checkbox" checked={s.includeSystemAudio} onChange={(e) => void update({ includeSystemAudio: e.target.checked })} />
              <span className="toggle-slider" />
            </span>
          </label>
          <label className="toggle-row">
            <span className="toggle-row-label">
              Gravar sem transmissão
              <span className="toggle-row-hint">
                Clipa com o app aberto, mesmo sem transmitir (monitor principal). Usa a placa de vídeo o tempo todo.
              </span>
            </span>
            <span className="toggle-switch">
              <input
                type="checkbox"
                checked={s.recordWithoutStream}
                onChange={(e) => void update({ recordWithoutStream: e.target.checked })}
              />
              <span className="toggle-slider" />
            </span>
          </label>

          <p className="toggle-row-hint">
            {status.recording
              ? `Gravando — ${Math.floor(status.bufferedSec)}s no buffer. Aperte ${s.shortcut} pra salvar — os clipes ficam na aba "Clipes".`
              : s.recordWithoutStream
                ? "Iniciando a gravação..."
                : "Começa a gravar quando a transmissão iniciar."}
          </p>
          {status.lastError && <p className="toggle-row-hint">⚠ {status.lastError}</p>}
        </>
      )}
    </div>
  );
}
