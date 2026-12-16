#!/usr/bin/env bash
# Construit le moteur du correcteur (native/spell → src/features/editor/spell/wasm/marginalia_spell.wasm).
# Le .wasm est committé : l'app et la CI de publication n'ont pas besoin de Rust.
#   scripts/build-spell-wasm.sh          reconstruit et remplace le .wasm committé
#   scripts/build-spell-wasm.sh --check  reconstruit et échoue si le résultat diffère du .wasm committé
# Reproductible : chaîne Rust figée (native/spell/rust-toolchain.toml), dépendances figées
# (Cargo.lock, --locked), chemins de la machine retirés du binaire (--remap-path-prefix).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CRATE="$ROOT/native/spell"
OUT="$ROOT/src/features/editor/spell/wasm/marginalia_spell.wasm"
command -v cargo >/dev/null || { echo "cargo introuvable (https://rustup.rs)" >&2; exit 2; }
CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
cd "$CRATE"
rustup target add wasm32-unknown-unknown >/dev/null 2>&1 || true
export RUSTFLAGS="--remap-path-prefix=$CARGO_HOME=/cargo --remap-path-prefix=$CRATE=/marginalia-spell"
export CARGO_TARGET_DIR="$CRATE/target"
cargo build --locked --release --target wasm32-unknown-unknown
BUILT="$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/marginalia_spell.wasm"
if [[ "${1:-}" == "--check" ]]; then
  if cmp -s "$BUILT" "$OUT"; then echo "OK : $OUT identique à la reconstruction ($(sha256sum "$OUT" | cut -c1-16))"; exit 0; fi
  echo "ÉCHEC : $OUT diffère de la reconstruction" >&2
  sha256sum "$BUILT" "$OUT" >&2
  exit 1
fi
mkdir -p "$(dirname "$OUT")"
cp "$BUILT" "$OUT"
echo "$OUT : $(wc -c < "$OUT") octets, sha256 $(sha256sum "$OUT" | cut -d' ' -f1)"
