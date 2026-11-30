// Runs inside the guest process. Samples the game objects that the object
// manager registers, so field offsets can be derived from live memory.
const LOG = '/sdcard/Android/data/org.nb.container/files/agent.log';
const DUMP = '/sdcard/Android/data/org.nb.container/files/objects.txt';
const ADD_GAME_OBJECT = 0xfe2254;
const MAX_OBJECTS = 6;
const SAMPLES = 8;
const SAMPLE_BYTES = 0x200;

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

const objects = [];

function sample(tag) {
    if (objects.length === 0) return;
    let out = '--- ' + tag + '\n';
    for (const object of objects) {
        out += 'object ' + object + '\n';
        for (let offset = 0; offset < SAMPLE_BYTES; offset += 4) {
            try {
                const value = object.add(offset).readFloat();
                if (isFinite(value) && Math.abs(value) > 0.001 && Math.abs(value) < 100000) {
                    out += '  +0x' + offset.toString(16) + ' ' + value.toFixed(3) + '\n';
                }
            } catch (error) {
                break;
            }
        }
    }
    append(DUMP, out);
}

let installed = false;

function install(libg) {
    if (installed) return;
    installed = true;
    Interceptor.attach(libg.add(ADD_GAME_OBJECT), {
        onEnter(args) {
            const object = args[1];
            if (object.isNull()) return;
            const key = object.toString();
            if (objects.length < MAX_OBJECTS && objects.indexOf(object) < 0 &&
                objects.map(String).indexOf(key) < 0) {
                objects.push(object);
                log('object ' + objects.length + ' at ' + key);
            }
        }
    });
    let round = 0;
    const timer = setInterval(function () {
        round++;
        sample('sample ' + round + ' objects ' + objects.length);
        if (round >= SAMPLES) {
            clearInterval(timer);
            log('sampling done');
        }
    }, 2000);
    log('hooked addGameObject, sampling started');
}

log('agent start');

let ticks = 0;
const wait = setInterval(function () {
    ticks++;
    const libg = Process.findModuleByName('libg.so');
    if (libg) {
        clearInterval(wait);
        log('libg ' + libg.base + ' size ' + libg.size);
        install(libg);
    } else if (ticks > 900) {
        clearInterval(wait);
        log('libg never mapped');
    }
}, 100);