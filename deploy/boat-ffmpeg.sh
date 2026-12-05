#!/usr/bin/env bash
# Checks the encoder of the Boat render snapshot: Ubuntu 24.04's FFmpeg 6.1, the version
# the CI checks use. BtbN's FFmpeg 9.1 stalls on posts with several photos, and BtbN no
# longer publishes 9.0. Run inside a fresh `--no-env` sandbox, then save it with
# `boat snapshot <id> maddyvoice-ffmpeg`; the snapshot keeps this version when Boat
# updates its image.
set -euo pipefail
filters="$(/usr/bin/ffmpeg -hide_banner -filters)"
grep ' drawtext ' <<<"$filters" >/dev/null
/usr/bin/ffmpeg -hide_banner -h encoder=libx264 >/dev/null
/usr/bin/ffprobe -version >/dev/null
/usr/bin/ffmpeg -version | sed -n 1p
