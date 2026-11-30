// Runs inside the guest process. Two jobs: find the game library once it is
// mapped, and provide a local speed factor via the monotonic clock.
const LOG = '/sdcard/Android/data/org.nb.container/files/agent.log';
const SPEED_FILE = '/sdcard/Android/data/org.nb.container/files/speed.txt';

function log(message) {
    try {
        const file = new File(LOG, 'ab');
        file.write('[' + Process.id + '] ' + message + '\n');
        file.close();
    } catch (error) {
        // Diagnostics are best effort; never let them break the game.
    }
}

function readFactor() {
    try {
        const text = File.readAllText(SPEED_FILE).trim();
        const value = parseFloat(text);
        if (isFinite(value) && value >= 0.25 && value <= 4) return value;
    } catch (error) {
        // No file means the feature stays off.
    }
    return 1;
}

let factor = readFactor();
let installed = false;

function installClockScale() {
    if (installed || factor === 1) return;
    const address = Module.getGlobalExportByName('clock_gettime');
    if (!address) return;
    let baseReal = null;
    let baseVirtual = 0;
    let calls = 0;
    Interceptor.attach(address, {
        onEnter(args) { this.clock = args[0].toInt32(); this.out = args[1]; },
        onLeave(retval) {
            if (retval.toInt32() !== 0) return;
            if (this.clock !== 1) return; // CLOCK_MONOTONIC only; wall clock stays truthful.
            const seconds = this.out.readU64().toNumber();
            const nanos = this.out.add(8).readU64().toNumber();
            const real = seconds * 1e9 + nanos;
            if (baseReal === null) {
                baseReal = real;
                baseVirtual = real;
                return;
            }
            const virtual = baseVirtual + Math.round((real - baseReal) * factor);
            const whole = Math.floor(virtual / 1e9);
            this.out.writeU64(uint64(whole));
            this.out.add(8).writeU64(uint64(virtual - whole * 1e9));
            if (++calls % 600 === 0) log('scaled ' + calls + ' ticks at x' + factor);
        }
    });
    installed = true;
    log('clock scaling installed x' + factor);
}

function waitForGame() {
    const libg = Process.findModuleByName('libg.so');
    if (libg) {
        log('libg ' + libg.base + ' size ' + libg.size);
        installClockScale();
        return true;
    }
    return false;
}

log('agent start, factor ' + factor);
if (!waitForGame()) {
    let ticks = 0;
    const timer = setInterval(function () {
        ticks++;
        if (waitForGame()) {
            clearInterval(timer);
        } else if (ticks > 900) {
            clearInterval(timer);
            log('libg never mapped');
        }
    }, 100);
}