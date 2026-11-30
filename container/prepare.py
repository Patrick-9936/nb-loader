"""Prepare a disposable, pinned NewBlackbox checkout for the standalone host."""
from pathlib import Path
import subprocess
import sys
import xml.etree.ElementTree as ET

PIN = '89b59836c66f173756a4ae258cf379a957649820'
HERE = Path(__file__).resolve().parent
ANDROID = 'http://schemas.android.com/apk/res/android'
TOOLS = 'http://schemas.android.com/tools'

PERMISSIONS = {f'android.permission.{p}' for p in (
    'INTERNET', 'ACCESS_NETWORK_STATE', 'ACCESS_WIFI_STATE', 'CHANGE_WIFI_STATE', 'WAKE_LOCK',
    'VIBRATE', 'MODIFY_AUDIO_SETTINGS', 'REORDER_TASKS', 'FOREGROUND_SERVICE',
)}


def prepare(root):
    def git(*args):
        return subprocess.check_output(['git', '-C', str(root), *args], text=True).strip()

    if git('rev-parse', 'HEAD') != PIN or git('status', '--porcelain'):
        sys.exit('Нужна чистая рабочая копия закреплённой версии NewBlackbox.')
    git('apply', '--check', str(HERE / 'core.patch'))
    git('apply', str(HERE / 'core.patch'))

    # The general-purpose library requests permissions for hundreds of unrelated guests.
    # Filter its input manifest; the packaged manifest is checked separately after merging.
    manifest = root / 'Bcore/src/main/AndroidManifest.xml'
    ET.register_namespace('android', ANDROID)
    ET.register_namespace('tools', TOOLS)
    tree = ET.parse(manifest)
    seen = set()
    for child in list(tree.getroot()):
        if child.tag.startswith('uses-permission'):
            name = child.get(f'{{{ANDROID}}}name')
            if name not in PERMISSIONS or name in seen:
                tree.getroot().remove(child)
            seen.add(name)
    tree.write(manifest, encoding='utf-8', xml_declaration=True)

    settings = root / 'settings.gradle'
    text = settings.read_text()
    if text.count("include ':app'") != 1:
        sys.exit('Неожиданный состав модулей ядра.')
    settings.write_text(text.replace("include ':app'", '''include ':container', ':probeGuest'
project(':container').projectDir = file('../container')
project(':probeGuest').projectDir = file('../container/probe-guest')'''))


if __name__ == '__main__':
    prepare(Path(sys.argv[1]).resolve())
