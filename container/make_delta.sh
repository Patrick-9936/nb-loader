#!/bin/sh
# Generate the patch on the runner so neither APK travels over the phone's Internet link.
set -eu
new=$1
base_dir=$(mktemp -d)
trap 'rm -rf "$base_dir"' EXIT
for id in $(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/container.yml/runs?branch=$GITHUB_REF_NAME&status=completed&per_page=8" --jq '.workflow_runs[].id'); do
    if gh run download "$id" -R "$GITHUB_REPOSITORY" -n nb-container-unsigned -D "$base_dir" >/dev/null 2>&1; then
        old="$base_dir/container-normal-release-unsigned.apk"
        test -s "$old"
        mkdir -p delta
        sha256sum "$old" | cut -d' ' -f1 > delta/base.sha256
        sha256sum "$new" | cut -d' ' -f1 > delta/target.sha256
        zstd -q --patch-from="$old" "$new" -o delta/update.zst
        zstd -q -d --patch-from="$old" delta/update.zst -o "$base_dir/verified.apk"
        cmp "$new" "$base_dir/verified.apk"
        wc -c delta/update.zst
        exit 0
    fi
done
echo 'Первый релиз: предыдущая сборка недоступна.'
