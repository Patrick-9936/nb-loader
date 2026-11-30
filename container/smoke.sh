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
    adb shell dumpsys activity activities | grep -E 'topResumedActivity|mResumedActivity' || true
    adb logcat -d -t 2000 -s 'AndroidRuntime:E' 'BlackBoxCore:E' 'BActivityManager:E' | tail -35
    exit 1
fi
