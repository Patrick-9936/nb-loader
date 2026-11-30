// Runs inside the guest process. The gadget is loaded before the game maps its
// own libraries, so every step that needs libg waits for it to appear.
const LOG = '/sdcard/Android/data/org.nb.container/files/agent.log';

function log(message) {
    try {
        const file = new File(LOG, 'ab');
        file.write('[' + Process.id + '] ' + message + '\n');
        file.close();
    } catch (error) {
        // A guest without write access simply produces no diagnostics.
    }
}

let libg = null;
let attempts = 0;

function findLibg() {
    libg = Process.findModuleByName('libg.so');
    if (libg) {
        log('libg ' + libg.base + ' size ' + libg.size + ' after ' + attempts + ' ticks');
        const hits = Memory.scanSync(libg.base, libg.size,
            '7a 43 ea f6 96 d4 8f a5 87 fc f7 6c 85 18 b5 a7 92 ec f6 5d');
        log('fingerprint hits ' + hits.length);
        return true;
    }
    attempts++;
    return false;
}

log('agent start');

if (!findLibg()) {
    const timer = setInterval(function () {
        if (findLibg() || attempts > 600) {
            clearInterval(timer);
            if (!libg) log('libg never mapped');
        }
    }, 100);
}