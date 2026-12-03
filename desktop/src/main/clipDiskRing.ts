// Buffer circular do vídeo do clipe EM DISCO (arquivo temporário), não na memória do processo.
//
// Medido (2026-12-02): 60s em qualidade Máxima (~25 Mbps) somavam ~190 MB de vídeo guardado em
// Buffers no main (+~150 MB de cópias/fragmentação) — o maior consumo de RAM do app. Aqui cada
// pacote vai pro arquivo assim que chega (escrita pequena, fica no cache do SO e o Windows descarrega
// quando quiser) e a memória guarda só os metadados (posição/tamanho/timestamp).
//
// O arquivo é um anel: chegou no fim da capacidade, volta pro começo. A capacidade é bem maior que
// a duração do clipe (ver `ringCapacityBytes`), então o `trim()` do gravador descarta as amostras
// antigas ANTES de serem sobrescritas; se ainda assim o anel alcançar a amostra mais velha (bitrate
// acima do previsto), quem chama recebe `overwrittenUntil` e descarta tudo até ali.
import { app } from "electron";
import { closeSync, ftruncateSync, openSync, readdirSync, readSync, unlinkSync, writeSync } from "fs";
import { join } from "path";

export interface RingSpan {
  off: number;
  len: number;
}

// 2x o tamanho de `durationSec` no bitrate do encoder + folga (keyframes maiores, VBR estourando).
export function ringCapacityBytes(bitrateBps: number, durationSec: number): number {
  return Math.ceil((bitrateBps / 8) * durationSec * 2) + 32 * 1024 * 1024;
}

// Anéis de execuções que não fecharam direito (crash, processo morto): o nome leva o pid, então
// ninguém mais os apaga. Varre uma vez, na primeira abertura do anel.
let staleCleaned = false;
function cleanStaleRings(): void {
  if (staleCleaned) return;
  staleCleaned = true;
  const dir = app.getPath("temp");
  try {
    for (const name of readdirSync(dir)) {
      if (!/^ocs-clip-buffer-\d+\.bin$/.test(name) || name === `ocs-clip-buffer-${process.pid}.bin`) continue;
      try {
        unlinkSync(join(dir, name));
      } catch {
        // em uso por outra instância aberta — fica
      }
    }
  } catch {
    // temp ilegível — nada a limpar
  }
}

export class ClipDiskRing {
  private fd: number | null = null;
  private readonly path = join(app.getPath("temp"), `ocs-clip-buffer-${process.pid}.bin`);
  private capacity = 0;
  private head = 0;
  // Volta do anel em que `head` está — distingue "posição já reescrita" de "ainda não alcançada".
  private lap = 0;

  // Começa do zero (buffer novo). Arquivo criado sob demanda; não pré-aloca o tamanho todo.
  reset(capacityBytes: number): void {
    cleanStaleRings();
    if (this.fd === null) this.fd = openSync(this.path, "w+");
    else ftruncateSync(this.fd, 0);
    this.capacity = Math.max(8 * 1024 * 1024, capacityBytes);
    this.head = 0;
    this.lap = 0;
  }

  // Grava e devolve onde ficou. `lap`/`off` identificam a amostra pra checar sobrescrita depois.
  write(data: Buffer): RingSpan & { lap: number } {
    if (this.fd === null) throw new Error("anel do clipe fechado");
    if (this.head + data.length > this.capacity) {
      this.head = 0;
      this.lap++;
    }
    const off = this.head;
    writeSync(this.fd, data, 0, data.length, off);
    this.head += data.length;
    return { off, len: data.length, lap: this.lap };
  }

  // A amostra gravada em (lap, off) ainda está intacta? Foi sobrescrita se o anel já deu a volta
  // e passou por cima da posição dela.
  intact(span: RingSpan & { lap: number }): boolean {
    if (span.lap === this.lap) return true;
    if (span.lap === this.lap - 1) return span.off >= this.head;
    return false;
  }

  read(span: RingSpan): Buffer {
    if (this.fd === null) throw new Error("anel do clipe fechado");
    const buf = Buffer.allocUnsafe(span.len);
    readSync(this.fd, buf, 0, span.len, span.off);
    return buf;
  }

  close(): void {
    if (this.fd === null) return;
    try {
      closeSync(this.fd);
      unlinkSync(this.path);
    } catch {
      // arquivo temporário — o SO limpa se sobrar
    }
    this.fd = null;
  }
}
