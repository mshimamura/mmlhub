#!/usr/bin/env bash
# Fetch and build the pinned mucomDotNET revision into .tools/ (gitignored).
# The upstream tree and its DLLs are NOT bundled in this repository.
# Licenses: mucomDotNET GPL-3.0, musicDriverInterface.dll MIT,
# MDSound.dll GPL-3.0 (author answer 2026-12-22, mucomDotNET issue #21).
# See THIRD_PARTY_NOTICES.md.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TOOLS_DIR="${TOOLS_DIR:-$REPO_ROOT/.tools}"
MUCOM_DIR="$TOOLS_DIR/mucomDotNET"
MUCOM_REPO="https://github.com/kuma4649/mucomDotNET.git"
MUCOM_REV="f0403762a37028c77afe23193bd674d7bf6efaf7"

mkdir -p "$TOOLS_DIR"

# --- .NET SDK -------------------------------------------------------------
if [ -x "$TOOLS_DIR/dotnet/dotnet" ]; then
  DOTNET="$TOOLS_DIR/dotnet/dotnet"
elif command -v dotnet >/dev/null 2>&1; then
  DOTNET="$(command -v dotnet)"
else
  echo "Installing .NET SDK 8 into $TOOLS_DIR/dotnet ..."
  curl -sSL https://dot.net/v1/dotnet-install.sh -o "$TOOLS_DIR/dotnet-install.sh"
  bash "$TOOLS_DIR/dotnet-install.sh" --channel 8.0 --install-dir "$TOOLS_DIR/dotnet"
  DOTNET="$TOOLS_DIR/dotnet/dotnet"
fi
echo "dotnet: $DOTNET ($("$DOTNET" --version))"

# --- mucomDotNET checkout (pinned) ----------------------------------------
if [ -d "$MUCOM_DIR/.git" ]; then
  echo "mucomDotNET checkout exists; verifying revision"
  git -C "$MUCOM_DIR" fetch --quiet origin "$MUCOM_REV" || true
  git -C "$MUCOM_DIR" checkout --quiet "$MUCOM_REV"
elif [ -d "$MUCOM_DIR" ]; then
  echo "mucomDotNET directory exists without .git (local copy); leaving as-is"
  echo "WARNING: revision not verified. Delete $MUCOM_DIR and re-run for a pinned checkout."
else
  git clone "$MUCOM_REPO" "$MUCOM_DIR"
  git -C "$MUCOM_DIR" checkout --quiet "$MUCOM_REV"
fi

# --- Build tools + sidecar -------------------------------------------------
# Targets are net6.0; built with SDK 8 and run with DOTNET_ROLL_FORWARD.
"$DOTNET" build "$MUCOM_DIR/Vgm_NET5/Vgm_NET6.csproj" -c Release
"$DOTNET" build "$MUCOM_DIR/Wav_NET5/Wav_NET6.csproj" -c Release
"$DOTNET" build "$REPO_ROOT/backends/mucomdotnet/sidecar/mucom-sidecar.csproj" -c Release \
  -p:MucomDotNETDir="$MUCOM_DIR" -o "$TOOLS_DIR/sidecar"

echo "Done. Tools:"
echo "  $MUCOM_DIR/Vgm_NET5/bin/Release/net6.0/mucomDotNET2vgm.dll"
echo "  $MUCOM_DIR/Wav_NET5/bin/Release/net6.0/mucomDotNET2wav.dll"
echo "  $TOOLS_DIR/sidecar/mucom-sidecar.dll"
