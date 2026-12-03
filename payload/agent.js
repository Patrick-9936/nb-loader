// NULL'S LOADER agent. Runs inside the guest process (Frida gadget runtime).
// It loads the downloaded module.js and keeps a small diagnostic log.
'use strict';

var FILES = '/data/data/org.nb.container/files';
var LOG = FILES + '/agent.log';
var MODULE_PATHS = [
    FILES + '/module.js',
    '/data/data/org.nb.container/blackbox/data/user/0/daniillnull.nulls.brawlstars/files/module.js',
    '/sdcard/Android/data/org.nb.container/files/module.js'
];

function log(message) {
    try {
        var f = new File(LOG, 'ab');
        f.write('[' + Process.id + '] ' + message + '\n');
        f.close();
    } catch (e) {
        // Logging must never break the agent.
    }
}

function readText(path) {
    var file = null;
    try {
        file = new File(path, 'rb');
        if (typeof file.readAllText === 'function') {
            var direct = file.readAllText();
            file.close();
            return direct;
        }
        var bytes = [];
        for (;;) {
            var buffer;
            try { buffer = file.readBytes(65536); } catch (e) { break; }
            if (!buffer) break;
            var chunk = new Uint8Array(buffer);
            if (chunk.length === 0) break;
            for (var i = 0; i < chunk.length; i++) bytes.push(chunk[i]);
            if (chunk.length < 65536) break;
        }
        try { file.close(); } catch (e) {}
        return utf8(bytes);
    } catch (e) {
        try { if (file) file.close(); } catch (ignored) {}
        log('read failed ' + path + ': ' + e);
        return null;
    }
}

function utf8(bytes) {
    var out = '';
    var i = 0;
    while (i < bytes.length) {
        var b = bytes[i++];
        if (b < 0x80) {
            out += String.fromCharCode(b);
        } else if (b >= 0xC0 && b < 0xE0) {
            var b2 = bytes[i++] & 0x3F;
            out += String.fromCharCode(((b & 0x1F) << 6) | b2);
        } else if (b >= 0xE0 && b < 0xF0) {
            var b3 = bytes[i++] & 0x3F;
            var b4 = bytes[i++] & 0x3F;
            out += String.fromCharCode(((b & 0x0F) << 12) | (b3 << 6) | b4);
        } else if (b >= 0xF0) {
            var c2 = bytes[i++] & 0x3F;
            var c3 = bytes[i++] & 0x3F;
            var c4 = bytes[i++] & 0x3F;
            var cp = (((b & 0x07) << 18) | (c2 << 12) | (c3 << 6) | c4) - 0x10000;
            out += String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 0x3FF));
        } else {
            out += '?';
        }
    }
    return out;
}

function processName() {
    try {
        var cmd = readText('/proc/self/cmdline');
        if (!cmd) return '?';
        var zero = cmd.indexOf('\u0000');
        return zero >= 0 ? cmd.substring(0, zero) : cmd;
    } catch (e) {
        return '?';
    }
}

log('=== agent start pid=' + Process.id + ' process=' + processName() + ' ===');

var source = null;
var sourcePath = null;
for (var i = 0; i < MODULE_PATHS.length; i++) {
    var candidate = readText(MODULE_PATHS[i]);
    if (candidate && candidate.length > 0) {
        source = candidate;
        sourcePath = MODULE_PATHS[i];
        break;
    }
}

if (!source) {
    log('module.js not found');
} else {
    log('module loaded: ' + sourcePath + ' chars=' + source.length);
    try {
        (0, eval)(source);
        log('module evaluated ok');
    } catch (error) {
        log('EVAL ERROR: ' + error + '\n' + (error && error.stack ? error.stack : ''));
    }
}

setInterval(function () {
    log('alive');
}, 30000);
