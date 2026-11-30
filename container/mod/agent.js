// Runs inside the guest process. Collects ground truth for offset discovery:
// the object manager and the game objects it tracks.
const LOG = '/sdcard/Android/data/org.nb.container/files/agent.log';
const DUMP = '/sdcard/Android/data/org.nb.container/files/objects.txt';
const ADD_GAME_OBJECT = 0xfe2254;

function append(path, text) {
    try {
        const file = new File(path, 'ab');
        file.write(text);
        file.close();
    } catch (error) {
        // Diagnostics are best effort.
    }
}

function log(message) {
    append(LOG, '[' + Process.id + '] ' + message + '\n');
}

function hexdump(address, length) {
    const parts = [];
    for (let i = 0; i < length; i += 16) {
        const chunk = address.add(i).readByteArray(16);
        if (chunk === null) break;
        const bytes = new Uint8Array(chunk);
        let line = i.toString(16).padStart(3, '0') + ': ';
        for (let j = 0; j < bytes.length; j++) line += bytes[j].toString(16).padStart(2, '0') + ' ';
        parts.push(line);
    }
    return parts.join('\n');
}

let installed = false;
let manager = null;
let dumps = 0;

function install(libg) {
    if (installed) return;
    installed = true;
    Interceptor.attach(libg.add(ADD_GAME_OBJECT), {
        onEnter(args) {
            manager = args[0];
            const object = args[1];
            if (object.isNull()) return;
            if (dumps < 8) {
                dumps++;
                append(DUMP, 'object ' + object + ' manager ' + manager + '\n' +
                    hexdump(object, 0x120) + '\n\n');
            }
            if (dumps === 8) log('collected ' + dumps + ' objects, manager ' + manager);
        }
    });
    log('hooked addGameObject at ' + libg.add(ADD_GAME_OBJECT));
}

console.log('agent start');
log('agent start');

let ticks = 0;
const timer = setInterval(function () {
    ticks++;
    const libg = Process.findModuleByName('libg.so');
    if (libg) {
        clearInterval(timer);
        log('libg ' + libg.base + ' size ' + libg.size);
        install(libg);
    } else if (ticks > 900) {
        clearInterval(timer);
        log('libg never mapped');
    }
}, 100);