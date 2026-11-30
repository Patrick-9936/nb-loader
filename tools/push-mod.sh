#!/bin/sh
# Copies the mod payload to the phone. The container APK is not touched.
# Usage: sh tools/push-mod.sh <adb-serial> [gadget.so] [agent.js]
set -eu
test "$#" -ge 1 || { echo 'Укажи серийный номер adb.' >&2; exit 2; }
serial=$1
gadget=${2:-/storage/DE29-FDFF/Download/frida/libgadget.so}
agent=${3:-container/mod/agent.js}
dir=/sdcard/Android/data/org.nb.container/files
test -s "$gadget" || { echo "Нет файла $gadget" >&2; exit 1; }
test -s "$agent" || { echo "Нет файла $agent" >&2; exit 1; }
adb -s "$serial" shell mkdir -p "$dir"
adb -s "$serial" push "$gadget" "$dir/libgadget.so"
printf '%s\n' '{' '  "interaction": {' '    "type": "script",' \
  '    "path": "/sdcard/Android/data/org.nb.container/files/agent.js",' \
  '    "on_change": "reload"' '  },' '  "runtime": "v8",' \
  '  "log": { "level": "info", "console": true }' '}' > "$TMPDIR/libgadget.config.so"
adb -s "$serial" push "$TMPDIR/libgadget.config.so" "$dir/libgadget.config.so"
adb -s "$serial" push "$agent" "$dir/agent.js"
adb -s "$serial" shell ls -l "$dir"