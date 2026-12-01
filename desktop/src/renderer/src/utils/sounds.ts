// Som curto de confirmação "clipe salvo" (dois tons subindo), gerado na hora com WebAudio — sem
// arquivo de áudio. O próprio app fica fora da captura de áudio (transmissão e clipe), então os
// espectadores não ouvem.
let ctx: AudioContext | null = null;

export function playClipSavedSound(): void {
  try {
    ctx ??= new AudioContext();
    if (ctx.state === "suspended") void ctx.resume();
    const start = ctx.currentTime + 0.01;
    [880, 1320].forEach((freq, i) => {
      const osc = ctx!.createOscillator();
      const gain = ctx!.createGain();
      const t = start + i * 0.09;
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(0.18, t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
      osc.connect(gain).connect(ctx!.destination);
      osc.start(t);
      osc.stop(t + 0.17);
    });
  } catch {
    // Sem saída de áudio — nada a fazer.
  }
}
