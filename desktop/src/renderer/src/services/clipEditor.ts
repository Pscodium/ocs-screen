// Corte de clipe no próprio app (aba "Clipes" → editor) SEM recodificar — qualidade idêntica ao
// original e quase instantâneo:
//
//   MP4 (mp4box.js) → pacotes H.264/Opus dentro do corte → MP4 novo (mp4-muxer) + edit list
//
// O vídeo precisa começar num keyframe (o clipe tem um a cada 2s), então os pacotes copiados
// começam no keyframe ANTERIOR ao início escolhido e um edit list (`edts/elst`) em CADA track
// (vídeo e áudio, o mesmo deslocamento) manda o player pular esse trecho — o corte fica exato no
// frame. Áudio e vídeo carregam o mesmo pré-trecho: player que ignore o edit list mostra o trecho a
// mais, mas nunca dessincroniza (bug real da 1ª versão: edit list só no vídeo, áudio cortado no
// início exato — no Filmes e TV o som saía deslocado em até 2s). Medido antes de escolher isso:
// recodificar com WebCodecs (encoder do Chromium) perdia detalhe visível (SSIM 0.95 a 22 Mbps
// contra um original de 18 Mbps).
//
// Players que ignoram edit list (raros: Chrome, Edge, Firefox, Filmes e TV/WMP, VLC e ffmpeg
// respeitam) mostram até ~2s a mais no começo do vídeo.
import { createFile, DataStream, Endianness, MP4BoxBuffer, type Sample } from "mp4box";
import { ArrayBufferTarget, Muxer } from "mp4-muxer";

export interface TrimRange {
  startSec: number;
  endSec: number;
}

// Preskip padrão do encoder Opus do addon (ver clipRecorder.ts) — usado se o arquivo não trouxer dOps.
const DEFAULT_OPUS_PRESKIP = 312;

interface Demuxed {
  video: { samples: Sample[]; codec: string; width: number; height: number; description: Uint8Array };
  audio: { samples: Sample[]; channels: number; sampleRate: number; opusHead: Uint8Array } | null;
}

type TrakLike = {
  mdia: { minf: { stbl: { stsd: { entries: Array<Record<string, unknown>> } } } };
};

type DOps = { OutputChannelCount: number; PreSkip: number; InputSampleRate: number; OutputGain: number };

function boxBytes(box: { write(stream: DataStream): void }): Uint8Array {
  const stream = new DataStream(undefined, 0, Endianness.BIG_ENDIAN);
  box.write(stream);
  return new Uint8Array(stream.buffer as ArrayBuffer, 8); // sem o cabeçalho (tamanho + tipo) do box
}

function opusHeadFrom(dOps: DOps | undefined, channels: number, sampleRate: number): Uint8Array {
  const b = new Uint8Array(19);
  const v = new DataView(b.buffer);
  b.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64]); // "OpusHead"
  b[8] = 1;
  b[9] = dOps?.OutputChannelCount ?? channels;
  v.setUint16(10, dOps?.PreSkip ?? DEFAULT_OPUS_PRESKIP, true);
  v.setUint32(12, dOps?.InputSampleRate ?? sampleRate, true);
  v.setInt16(16, dOps?.OutputGain ?? 0, true);
  b[18] = 0;
  return b;
}

function demux(buffer: ArrayBuffer): Demuxed {
  const file = createFile();
  const samples = new Map<number, Sample[]>();
  let videoId = -1;
  let audioId = -1;
  let result: Demuxed | null = null;
  let error: Error | null = null;
  file.onError = (_module: string, message: string) => {
    error = new Error(message);
  };
  file.onReady = (info) => {
    const v = info.videoTracks[0];
    const a = info.audioTracks[0];
    if (!v) {
      error = new Error("O arquivo não tem vídeo.");
      return;
    }
    const vEntry = (file.getTrackById(v.id) as unknown as TrakLike).mdia.minf.stbl.stsd.entries[0] as { avcC?: { write(s: DataStream): void } };
    if (!vEntry.avcC) {
      error = new Error("Só clipes H.264 podem ser editados.");
      return;
    }
    videoId = v.id;
    result = {
      video: {
        samples: [],
        codec: v.codec,
        width: v.video?.width ?? v.track_width,
        height: v.video?.height ?? v.track_height,
        description: boxBytes(vEntry.avcC),
      },
      audio: null,
    };
    file.setExtractionOptions(v.id, undefined, { nbSamples: 1_000_000 });
    if (a && a.codec.toLowerCase().startsWith("opus")) {
      audioId = a.id;
      const aEntry = (file.getTrackById(a.id) as unknown as TrakLike).mdia.minf.stbl.stsd.entries[0] as { dOps?: DOps };
      const channels = a.audio?.channel_count ?? 2;
      const sampleRate = a.audio?.sample_rate ?? 48000;
      result.audio = { samples: [], channels, sampleRate, opusHead: opusHeadFrom(aEntry.dOps, channels, sampleRate) };
      file.setExtractionOptions(a.id, undefined, { nbSamples: 1_000_000 });
    }
    file.start();
  };
  file.onSamples = (id: number, _user: unknown, list: Sample[]) => {
    const arr = samples.get(id) ?? [];
    for (const s of list) arr.push(s);
    samples.set(id, arr);
  };
  file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(buffer, 0), true);
  file.flush();
  if (error) throw error;
  const out = result as Demuxed | null;
  if (!out) throw new Error("Não deu pra ler o clipe (MP4 incompleto?).");
  out.video.samples = samples.get(videoId) ?? [];
  if (out.audio) out.audio.samples = samples.get(audioId) ?? [];
  return out;
}

const sampleUs = (s: Sample) => Math.round((s.cts * 1e6) / s.timescale);
const durationUs = (s: Sample) => Math.round((s.duration * 1e6) / s.timescale);

// ---------- edit list (pós-processamento do MP4 do mp4-muxer) ----------

interface BoxRef {
  type: string;
  start: number;
  size: number;
}

function childBoxes(view: DataView, from: number, to: number): BoxRef[] {
  const boxes: BoxRef[] = [];
  let pos = from;
  while (pos + 8 <= to) {
    let size = view.getUint32(pos);
    const type = String.fromCharCode(view.getUint8(pos + 4), view.getUint8(pos + 5), view.getUint8(pos + 6), view.getUint8(pos + 7));
    if (size === 1) size = Number(view.getBigUint64(pos + 8));
    else if (size === 0) size = to - pos;
    if (size < 8 || pos + size > to) break;
    boxes.push({ type, start: pos, size });
    pos += size;
  }
  return boxes;
}

const find = (boxes: BoxRef[], type: string) => boxes.find((b) => b.type === type);

// mvhd/tkhd/mdhd: versão 0 = campos de 32 bits, 1 = 64 bits. Offsets a partir do início do box.
function readTimescale(view: DataView, box: BoxRef): number {
  const v1 = view.getUint8(box.start + 8) === 1;
  return view.getUint32(box.start + (v1 ? 28 : 20));
}

function writeDuration(view: DataView, box: BoxRef, durationOffsetV0: number, durationOffsetV1: number, value: number): void {
  if (view.getUint8(box.start + 8) === 1) view.setBigUint64(box.start + durationOffsetV1, BigInt(value));
  else view.setUint32(box.start + durationOffsetV0, Math.min(0xffffffff, value));
}

// Insere `edts/elst` (1 entrada) em todo track: começa a exibir em `mediaTimeUs` (tempo de mídia do
// track) e dura `segmentUs`. Também acerta a duração dos tracks/filme pra bater com o corte.
// Exige moov DEPOIS do mdat (fastStart desligado) — senão os offsets de chunk (stco) mudariam.
function addEditLists(file: Uint8Array, mediaTimeUs: number, segmentUs: number): Uint8Array {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const top = childBoxes(view, 0, file.byteLength);
  const moov = find(top, "moov");
  const mdat = find(top, "mdat");
  if (!moov || !mdat || moov.start < mdat.start) throw new Error("MP4 inesperado (moov antes do mdat).");
  const moovKids = childBoxes(view, moov.start + 8, moov.start + moov.size);
  const mvhd = find(moovKids, "mvhd");
  if (!mvhd) throw new Error("MP4 sem mvhd.");
  const movieTimescale = readTimescale(view, mvhd);

  const segment = Math.round((segmentUs * movieTimescale) / 1e6);
  writeDuration(view, mvhd, 24, 32, segment);
  const inserts: { at: number; trak: BoxRef; edts: Uint8Array }[] = [];
  for (const trak of moovKids.filter((b) => b.type === "trak")) {
    const trakKids = childBoxes(view, trak.start + 8, trak.start + trak.size);
    const tkhd = find(trakKids, "tkhd");
    const mdia = find(trakKids, "mdia");
    if (!tkhd || !mdia) continue;
    const mdhd = find(childBoxes(view, mdia.start + 8, mdia.start + mdia.size), "mdhd");
    if (!mdhd) continue;
    const mediaTime = Math.round((mediaTimeUs * readTimescale(view, mdhd)) / 1e6);

    // edts(8) + elst(8 + 4 versão/flags + 4 contagem + 12 entrada v0) = 36 bytes
    const edts = new Uint8Array(36);
    const e = new DataView(edts.buffer);
    e.setUint32(0, 36);
    edts.set([0x65, 0x64, 0x74, 0x73], 4); // "edts"
    e.setUint32(8, 28);
    edts.set([0x65, 0x6c, 0x73, 0x74], 12); // "elst"
    e.setUint32(16, 0); // versão 0, flags 0
    e.setUint32(20, 1); // 1 entrada
    e.setUint32(24, Math.min(0xffffffff, segment));
    e.setInt32(28, mediaTime);
    e.setUint16(32, 1); // media_rate_integer
    e.setUint16(34, 0); // media_rate_fraction
    // Duração do track em unidades do FILME (tkhd: offset 28 v0 / 36 v1).
    writeDuration(view, tkhd, 28, 36, segment);
    inserts.push({ at: tkhd.start + tkhd.size, trak, edts });
  }
  if (inserts.length === 0) throw new Error("MP4 sem tracks.");

  const added = inserts.reduce((acc, x) => acc + x.edts.byteLength, 0);
  const out = new Uint8Array(file.byteLength + added);
  let src = 0;
  let dst = 0;
  for (const x of inserts) {
    out.set(file.subarray(src, x.at), dst);
    dst += x.at - src;
    out.set(x.edts, dst);
    dst += x.edts.byteLength;
    src = x.at;
  }
  out.set(file.subarray(src), dst);
  // Tamanhos: moov cresce com tudo; cada trak com o seu (posição do trak desloca pelos anteriores).
  const o = new DataView(out.buffer);
  o.setUint32(moov.start, o.getUint32(moov.start) + added);
  let shift = 0;
  for (const x of inserts) {
    const pos = x.trak.start + shift;
    o.setUint32(pos, o.getUint32(pos) + x.edts.byteLength);
    shift += x.edts.byteLength;
  }
  return out;
}

export async function exportTrimmedClip(url: string, range: TrimRange, onProgress: (fraction: number) => void): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Falha ao ler o clipe (${response.status}).`);
  const buffer = await response.arrayBuffer();
  onProgress(0.3);
  const { video, audio } = demux(buffer);
  onProgress(0.5);

  const startUs = Math.max(0, Math.round(range.startSec * 1e6));
  const endUs = Math.round(range.endSec * 1e6);
  if (endUs - startUs < 100_000) throw new Error("Corte curto demais.");

  // Último keyframe antes (ou no) início do corte; último frame que COMEÇA antes do fim.
  const vs = video.samples; // ordem de decodificação = exibição (sem B-frames)
  let first = 0;
  for (let i = 0; i < vs.length; i++) {
    if (sampleUs(vs[i]) > startUs) break;
    if (vs[i].is_sync) first = i;
  }
  let last = vs.length - 1;
  while (last > first && sampleUs(vs[last]) >= endUs) last--;
  if (!vs[first]?.is_sync) throw new Error("Clipe sem keyframe no começo.");
  const baseUs = sampleUs(vs[first]);
  const lastEndUs = sampleUs(vs[last]) + durationUs(vs[last]);

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: "avc", width: video.width, height: video.height },
    audio: audio ? { codec: "opus", numberOfChannels: audio.channels, sampleRate: audio.sampleRate } : undefined,
    // moov no fim — o edit list é inserido no moov sem deslocar os dados (ver addVideoEditList).
    fastStart: false,
    // Vídeo começa em 0 (keyframe); áudio relativo ao mesmo keyframe — mantém o alinhamento.
    firstTimestampBehavior: "cross-track-offset",
  });

  // Intercala por tempo; áudio e vídeo relativos ao MESMO keyframe (o edit list desloca os dois
  // de volta pro início do corte).
  const audioIn = audio ? audio.samples.filter((s) => s.data && sampleUs(s) >= baseUs && sampleUs(s) < Math.min(endUs, lastEndUs)) : [];
  let ai = 0;
  const pushAudioUntil = (us: number) => {
    while (audio && ai < audioIn.length && sampleUs(audioIn[ai]) <= us) {
      const s = audioIn[ai];
      muxer.addAudioChunkRaw(
        s.data!,
        "key",
        sampleUs(s) - baseUs,
        durationUs(s),
        ai === 0 ? { decoderConfig: { codec: "opus", numberOfChannels: audio.channels, sampleRate: audio.sampleRate, description: audio.opusHead } } : undefined,
      );
      ai++;
    }
  };
  for (let i = first; i <= last; i++) {
    const s = vs[i];
    if (!s.data) continue;
    pushAudioUntil(sampleUs(s));
    muxer.addVideoChunkRaw(
      s.data,
      s.is_sync ? "key" : "delta",
      sampleUs(s) - baseUs,
      durationUs(s),
      i === first ? { decoderConfig: { codec: video.codec, codedWidth: video.width, codedHeight: video.height, description: video.description } } : undefined,
    );
  }
  pushAudioUntil(Number.MAX_SAFE_INTEGER);
  muxer.finalize();
  onProgress(0.9);

  const out = addEditLists(new Uint8Array(muxer.target.buffer), startUs - baseUs, Math.min(endUs, lastEndUs) - startUs);
  onProgress(1);
  return out;
}
