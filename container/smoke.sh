#!/bin/sh
set -eu
# This script is only for the temporary Actions emulator.
test "${GITHUB_ACTIONS:-}" = true
test "$(adb shell getprop ro.kernel.qemu | tr -d '\r')" = 1
out=container/build/outputs/apk
probe=container/probe-guest/build/outputs/apk
adb install "$out"/normal/debug/*.apk
adb install "$out"/probe/debug/*.apk
adb install "$probe"/debug/*.apk
adb install "$probe"/androidTest/debug/*.apk
adb shell am instrument -w org.nb.sampleguest.test/androidx.test.runner.AndroidJUnitRunner > "$RUNNER_TEMP/container-test.txt"
cat "$RUNNER_TEMP/container-test.txt"
if ! grep -Fq 'OK (2 tests)' "$RUNNER_TEMP/container-test.txt"; then
    adb shell getprop ro.product.cpu.abilist
    adb shell dumpsys activity activities | grep -E 'topResumedActivity|mResumedActivity' || true
    adb shell dumpsys activity exit-info org.nb.container | head -40
    adb logcat -d -b crash | tail -100
    adb logcat -d -b system | grep -E 'org.nb.container|Background activity start' | tail -35 || true
    exit 1
fi
