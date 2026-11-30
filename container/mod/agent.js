// Runs inside the guest process. Deliberately small: it proves control over the
// game process and reports where the native client is mapped.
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

log('agent start');

const libg = Process.findModuleByName('libg.so');
log('libg ' + (libg ? libg.base + ' size ' + libg.size : 'not mapped'));

if (libg) {
    const pattern = '7a 43 ea f6 96 d4 8f a5 87 fc f7 6c 85 18 b5 a7 92 ec f6 5d';
    const hits = Memory.scanSync(libg.base, libg.size, pattern);
    log('fingerprint hits ' + hits.length);
}