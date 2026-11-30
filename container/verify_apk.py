"""Inspect the packaged release, not the source manifest or the Gradle exit code."""
from pathlib import Path
import re
import subprocess
import sys
from zipfile import ZipFile
from prepare import PERMISSIONS

APP_ID = 'org.nb.container'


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
    with ZipFile(apk) as z:
        names = z.namelist()
        if 'lib/arm64-v8a/libblackbox.so' not in names:
            sys.exit('В APK отсутствует ядро arm64.')
        injected = [name for name in names if 'gadget' in name.lower() or name.endswith('/agent.js')]
        if mode == 'plain' and injected:
            sys.exit('В обычную сборку попал посторонний агент.')
        if mode == 'mod' and ('assets/nb/agent.js' not in names or
                              'lib/arm64-v8a/libgadget.so' not in names):
            sys.exit('В сборку с модом не попал агент или его среда исполнения.')
        if z.testzip() is not None:
            sys.exit('Ошибка контрольной суммы ZIP.')
    print(f'{apk.name}: {apk.stat().st_size} Б, режим {mode}, манифест и содержимое проверены.')


if __name__ == '__main__':
    if len(sys.argv) != 4:
        sys.exit('Использование: verify_apk.py <aapt> <plain|mod> <apk>')
    verify(sys.argv[1], sys.argv[2], Path(sys.argv[3]))