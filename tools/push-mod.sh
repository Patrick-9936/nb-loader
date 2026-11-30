#!/bin/sh
# Copies the mod payload into the app's private files directory over adb.
# The container APK is not touched; the game reads these files on next launch.
# Usage: sh tools/push-mod.sh <adb-serial> [gadget.so] [agent.js]
set -eu
test "$#" -ge 1 || { echo 'Укажи серийный номер adb.' >&2; exit 2; }
serial=$1
gadget=${2:-/storage/DE29-FDFF/Download/frida/libgadget.so}
agent=${3:-container/mod/agent.js}
pkg=org.nb.container
test -s "$gadget" || { echo "Нет файла $gadget" >&2; exit 1; }
test -s "$agent" || { echo "Нет файла $agent" >&2; exit 1; }
staging=$(mktemp -d "$TMPDIR/nb-push.XXXXXX")
trap 'rm -rf "$staging"' EXIT
cp "$gadget" "$staging/libgadget.so"
cp "$agent" "$staging/agent.js"
printf '%s\n' '{' '  "interaction": {' '    "type": "script",' \
  '    "path": "/data/data/org.nb.container/files/agent.js",' \
  '    "on_change": "reload"' '  },' '  "runtime": "v8",' \
  '  "log": { "level": "info", "console": true }' '}' > "$staging/libgadget.config.so"

adb -s "$serial" shell "run-as $pkg mkdir -p files"
for name in libgadget.so libgadget.config.so agent.js; do
    adb -s "$serial" exec-out "run-as $pkg sh -c 'cat > files/$name'" < "$staging/$name"
done
adb -s "$serial" shell "run-as $pkg ls -l files"