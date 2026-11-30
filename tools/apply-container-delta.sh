#!/bin/sh
# Usage: sh tools/apply-container-delta.sh previous-unsigned.apk delta-directory new-unsigned.apk
set -eu
test "$#" -eq 3 || { echo 'Укажи исходный неподписанный APK, каталог дельты и новый путь APK.' >&2; exit 2; }
base=$1; delta=$2; out=$3
test -s "$base" && test ! -e "$out" || { echo 'Нет базового APK или выходной файл уже существует.' >&2; exit 1; }
expected_base=$(cat "$delta/base.sha256"); expected_new=$(cat "$delta/target.sha256")
test "$(sha256sum "$base" | cut -d' ' -f1)" = "$expected_base" || { echo 'Дельта предназначена для другой сборки.' >&2; exit 1; }
tmp=$(mktemp "$(dirname "$out")/.nb-update.XXXXXX")
trap 'rm -f "$tmp"' EXIT
zstd -q -df --patch-from="$base" "$delta/update.zst" -o "$tmp"
test "$(sha256sum "$tmp" | cut -d' ' -f1)" = "$expected_new" || { echo 'Контрольная сумма обновления не совпала.' >&2; exit 1; }
mv -- "$tmp" "$out"
