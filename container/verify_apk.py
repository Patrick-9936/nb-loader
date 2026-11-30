"""Inspect the packaged release, not the source manifest or the Gradle exit code."""
from pathlib import Path
import re
import subprocess
import sys
from zipfile import ZipFile
from prepare import PERMISSIONS

APP_ID = 'org.nb.container'
# Mod payloads live in external storage; the APK itself stays small.
MAX_BYTES = 6 * 1024 * 1024


def verify(aapt, mode, apk):
    def dump(what):
        return subprocess.check_output([aapt, 'dump', what, str(apk)], text=True)

    info = dump('badging')
    if f"package: name='{APP_ID}'" not in info or f"launchable-activity: name='{APP_ID}.LaunchActivity'" not in info:
        sys.exit('В APK неверная точка входа.')
    requested = set(re.findall(r"^uses-permission[^:]*: name='([^']+)'", dump('permissions'), re.M))
    extra = requested - PERMISSIONS - {APP_ID + '.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION'}
    missing = {'android.permission.INTERNET', 'android.permission.CHANGE_WIFI_STATE',
               'android.permission.ACCESS_WIFI_STATE', 'android.permission.WAKE_LOCK'} - requested
    if missing:
        sys.exit(f'В итоговом APK отсутствуют разрешения: {sorted(missing)}')
    if extra:
        sys.exit(f'Неожиданные разрешения итогового APK: {sorted(extra)}')
    if apk.stat().st_size > MAX_BYTES:
        sys.exit(f'APK слишком велик: {apk.stat().st_size} Б, мод должен жить вне его.')
    with ZipFile(apk) as z:
        names = z.namelist()
        if 'lib/arm64-v8a/libblackbox.so' not in names:
            sys.exit('В APK отсутствует ядро arm64.')
        if any('gadget' in name.lower() or name.endswith('/agent.js') for name in names):
            sys.exit('Мод попал внутрь APK; он должен лежать во внешнем каталоге.')
        if z.testzip() is not None:
            sys.exit('Ошибка контрольной суммы ZIP.')
    print(f'{apk.name}: {apk.stat().st_size} Б, режим {mode}, манифест и содержимое проверены.')


if __name__ == '__main__':
    if len(sys.argv) != 4:
        sys.exit('Использование: verify_apk.py <aapt> <plain|mod> <apk>')
    verify(sys.argv[1], sys.argv[2], Path(sys.argv[3]))