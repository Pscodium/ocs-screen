import type { useAppUpdater } from "../hooks/useAppUpdater";

interface UpdateButtonProps {
  updater: ReturnType<typeof useAppUpdater>;
}

// Compacto (só ícone; o resultado da checagem vai na cor + dica ao passar o mouse) — texto só com
// versão nova (curto: "v1.9.0", "42%", "Reiniciar"), pra não brigar por espaço com as abas.
// Botão de atualização da barra superior (estilo Discord): fica discreto quando não tem nada e
// acende em verde quando tem versão nova — mesmo depois de dispensar o modal. Clique checa na hora
// (sem versão nova) ou reabre o modal (com versão nova / baixando / baixada).
export function UpdateButton({ updater }: UpdateButtonProps) {
  const { phase, version, percent, manualCheck, check } = updater;

  let variant = "idle";
  let label: string | null = null;
  let title = "Verificar atualizações";
  let icon = <RefreshIcon spinning={manualCheck === "checking"} />;

  if (phase === "available") {
    variant = "available";
    label = version ? `v${version}` : "Atualizar";
    title = "Atualização disponível — clique para ver";
    icon = <DownloadIcon />;
  } else if (phase === "downloading") {
    variant = "available";
    label = `${percent}%`;
    title = "Baixando atualização";
    icon = <DownloadIcon />;
  } else if (phase === "downloaded") {
    variant = "available";
    label = "Reiniciar";
    title = "Atualização baixada — reinicie para aplicar";
    icon = <DownloadIcon />;
  } else if (phase === "error") {
    variant = "error";
    title = "Falha ao atualizar — clique para ver";
  } else if (manualCheck === "checking") {
    title = "Verificando...";
  } else if (manualCheck === "none") {
    variant = "ok";
    title = "Você está na versão mais recente";
    icon = <CheckIcon />;
  } else if (manualCheck === "error") {
    variant = "error";
    title = "Não foi possível verificar — clique pra tentar de novo";
  } else if (manualCheck === "live") {
    title = "Disponível ao encerrar a transmissão";
  }

  return (
    <button
      className={`update-btn update-btn-${variant}`}
      onClick={() => void check()}
      disabled={manualCheck === "checking"}
      title={title}
      aria-label={label ?? title}
    >
      {icon}
      {label && <span className="update-btn-label">{label}</span>}
    </button>
  );
}

function RefreshIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg
      className={spinning ? "update-btn-spin" : undefined}
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}

function DownloadIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 4v11" />
      <path d="M7 10l5 5 5-5" />
      <path d="M5 20h14" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12l5 5 9-10" />
    </svg>
  );
}
