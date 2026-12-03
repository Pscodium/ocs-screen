import { useEffect, useState } from "react";

// "Modo leve" (aba Configuração) — só neste PC (localStorage), desligado por padrão.
// Ligado: o seletor não faz preview ao vivo das telas (cada tela ao vivo é um capturer do Chromium
// decodificando o monitor inteiro — era o maior consumo de CPU do app parado, ~10%) nem relista a
// miniatura a cada poucos segundos: fica a primeira print.
const KEY = "ocs.performanceMode";
const EVENT = "ocs:performance-mode";

function read(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

export function setPerformanceMode(on: boolean): void {
  try {
    localStorage.setItem(KEY, on ? "1" : "0");
  } catch {
    // storage indisponível — vale só até fechar o app
  }
  window.dispatchEvent(new CustomEvent(EVENT, { detail: on }));
}

export function usePerformanceMode(): boolean {
  const [on, setOn] = useState(read);
  useEffect(() => {
    const handler = (e: Event) => setOn((e as CustomEvent<boolean>).detail);
    window.addEventListener(EVENT, handler);
    return () => window.removeEventListener(EVENT, handler);
  }, []);
  return on;
}
