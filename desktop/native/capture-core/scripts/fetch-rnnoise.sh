#!/bin/sh
# Baixa o RNNoise (supressão de ruído do microfone do clipe — ver DenoiseMic em AudioCaptureCore.cpp)
# pra vendor/rnnoise/. Como o resto de vendor/, não é versionado (política do .gitignore: SDK de
# terceiros fora do git); só é preciso pra RECOMPILAR o addon — o .node versionado já traz tudo.
#
# Origem: https://github.com/xiph/rnnoise, tag v0.2 (commit abaixo), licença BSD-3 (COPYING).
# Modelo: pesos indicados em `model_version` do próprio repo (~28MB de C gerado).
# Usa só os fontes de inferência de src/ (sem treino, sem RTCD x86 — o binding.gyp liga o caminho
# SSE do vec_avx.h e o AudioCaptureCore checa SSE4.1 em runtime).
set -e
COMMIT=904a876dce1f9ab8860c0a5000ed151f9f6eef58
cd "$(dirname "$0")/.."
DEST=vendor/rnnoise
[ -f "$DEST/src/rnnoise_data.c" ] && [ -f "$DEST/.commit" ] && [ "$(cat "$DEST/.commit")" = "$COMMIT" ] && exit 0
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -sSfL "https://github.com/xiph/rnnoise/archive/$COMMIT.tar.gz" -o "$tmp/src.tar.gz"
tar -xzf "$tmp/src.tar.gz" -C "$tmp"
SRC="$tmp/rnnoise-$COMMIT"
version=$(cat "$SRC/model_version")
curl -sSfL "https://media.xiph.org/rnnoise/models/rnnoise_data-$version.tar.gz" -o "$tmp/model.tar.gz"
tar -xzf "$tmp/model.tar.gz" -C "$SRC"
rm -rf "$DEST"
mkdir -p "$DEST/src/x86" "$DEST/include"
cp "$SRC/COPYING" "$DEST/"
cp "$SRC/include/rnnoise.h" "$DEST/include/"
cp "$SRC"/src/*.h "$DEST/src/"
cp "$SRC"/src/x86/*.h "$DEST/src/x86/"
for f in denoise rnn pitch kiss_fft celt_lpc nnet nnet_default parse_lpcnet_weights rnnoise_tables rnnoise_data; do
  cp "$SRC/src/$f.c" "$DEST/src/"
done
echo "$COMMIT" > "$DEST/.commit"
echo "rnnoise: $COMMIT (modelo $version) em $DEST"
