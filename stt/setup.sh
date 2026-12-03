#!/bin/sh
# Local Whisper (large-v3-turbo by default) for the Telegram gateway. The cache stays under ~/.openmausbot/stt.
set -eu
ROOT="${OMB_DATA_DIR:-$HOME/.openmausbot}/stt"
if python3 -c "import ensurepip" 2>/dev/null; then
  python3 -m venv "$ROOT/venv"
else
  # Debian/Ubuntu without python3-venv: build the venv bare and bootstrap pip into it.
  python3 -m venv --without-pip "$ROOT/venv"
  tmp=$(mktemp -d)
  curl -fsSL https://bootstrap.pypa.io/get-pip.py -o "$tmp/get-pip.py"
  "$ROOT/venv/bin/python" -I "$tmp/get-pip.py" -q
  rm -rf "$tmp"
fi
"$ROOT/venv/bin/pip" install -U pip
"$ROOT/venv/bin/pip" install 'faster-whisper==1.2.1' 'av>=14,<16'
echo "STT venv: $ROOT/venv"
echo "The model weights download on the first transcription."
