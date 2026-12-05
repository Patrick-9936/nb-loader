// In-guest AI agent served over a loopback HTTP API.
// Runs inside the guest process under the Frida gadget runtime (V8, arm64).
'use strict';

var CONFIG_PATH = '/data/data/com.blazehealth.tracker/files/uai_config.json';
var HOST = '127.0.0.1';
var PORT = 45999;
var VERSION = 'uai-1';

var DEFAULT_CONFIG = {
    base_url: 'https://api.openai.com/v1',
    chat_path: '/chat/completions',
    api_key: '',
    model: 'gpt-4o-mini',
    tool_mode: 'allow_all',
    max_steps: 12,
    temperature: 0.2,
    module: 'libg.so',
    headers: {},
    offsets: {},
    system: 'You are an in-process Android debugging agent. Use the provided tools to inspect and modify the guest process. Addresses may be strings like "libg+0x1234" or "0x1234abcd". Be concise and explain what you did.'
};

var config = null;
var runs = {};
var activeRun = null;

// Java bridge handles, populated inside Java.perform.
var incoming = null;
var outgoing = null;
var serverStarted = false;

// ---------------------------------------------------------------------------
// File / text helpers (Frida file API, works before Java is ready)
// ---------------------------------------------------------------------------

function fileRead(path) {
    var f = null;
    try {
        f = new File(path, 'rb');
        var text = f.readAllText();
        f.close();
        return text;
    } catch (e) {
        try { if (f) f.close(); } catch (ignored) {}
        return null;
    }
}

function fileWrite(path, text) {
    var f = null;
    try {
        f = new File(path, 'wb');
        f.write(text);
        f.flush();
        f.close();
        return true;
    } catch (e) {
        try { if (f) f.close(); } catch (ignored) {}
        console.log('[uai] config write failed: ' + e);
        return false;
    }
}

function utf8Encode(str) {
    var bytes = [];
    for (var i = 0; i < str.length; i++) {
        var c = str.charCodeAt(i);
        if (c < 0x80) {
            bytes.push(c);
        } else if (c < 0x800) {
            bytes.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
        } else if (c >= 0xD800 && c <= 0xDFFF) {
            var hi = c;
            var lo = str.charCodeAt(++i);
            var cp = 0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00);
            bytes.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
        } else {
            bytes.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
        }
    }
    return bytes;
}

function utf8Decode(bytes) {
    var out = '';
    var i = 0;
    while (i < bytes.length) {
        var b = bytes[i++];
        if (b < 0x80) {
            out += String.fromCharCode(b);
        } else if (b >= 0xC0 && b < 0xE0) {
            out += String.fromCharCode(((b & 0x1F) << 6) | (bytes[i++] & 0x3F));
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

function hexOfByte(b) {
    var s = (b & 0xFF).toString(16);
    return s.length === 1 ? '0' + s : s;
}

function bytesToHex(bytes, limit) {
    var n = limit === undefined ? bytes.length : Math.min(bytes.length, limit);
    var out = [];
    for (var i = 0; i < n; i++) out.push(hexOfByte(bytes[i]));
    return out.join(' ');
}

function hexToBytes(hex) {
    var clean = String(hex).replace(/[^0-9a-fA-F]/g, '');
    var out = [];
    for (var i = 0; i + 1 < clean.length; i += 2) {
        out.push(parseInt(clean.substr(i, 2), 16));
    }
    return out;
}

function uuid() {
    var t = Date.now().toString(16);
    var r = '';
    for (var i = 0; i < 4; i++) {
        r += Math.floor(Math.random() * 0x10000).toString(16);
    }
    return t + '-' + r;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function loadConfig() {
    var cfg = {};
    for (var k in DEFAULT_CONFIG) cfg[k] = DEFAULT_CONFIG[k];
    var raw = fileRead(CONFIG_PATH);
    if (raw === null || raw === '') {
        fileWrite(CONFIG_PATH, JSON.stringify(cfg, null, 2));
        return cfg;
    }
    try {
        var stored = JSON.parse(raw);
        for (var s in stored) {
            if (stored[s] !== undefined) cfg[s] = stored[s];
        }
    } catch (e) {
        console.log('[uai] bad config, using defaults: ' + e);
        fileWrite(CONFIG_PATH, JSON.stringify(cfg, null, 2));
    }
    return cfg;
}

function saveConfig() {
    fileWrite(CONFIG_PATH, JSON.stringify(config, null, 2));
}

function toolMode() {
    return config && config.tool_mode ? config.tool_mode : 'allow_all';
}

// ---------------------------------------------------------------------------
// Address resolution
// ---------------------------------------------------------------------------

function findModuleBase(name) {
    var candidates = [name];
    if (name.indexOf('.') < 0) {
        candidates.push(name + '.so');
    }
    for (var i = 0; i < candidates.length; i++) {
        var n = candidates[i];
        try { if (typeof Module !== 'undefined' && Module.findBaseAddress) { var b = Module.findBaseAddress(n); if (b !== null) return b; } } catch (e) {}
        try { if (Process.findModuleByName) { var m = Process.findModuleByName(n); if (m) return m.base; } } catch (e) {}
        try { if (Process.getModuleByName) { var g = Process.getModuleByName(n); if (g) return g.base; } } catch (e) {}
        try { if (typeof Module !== 'undefined' && Module.load) { var l = Module.load(n); if (l) return l.base; } } catch (e) {}
    }
    return null;
}

function resolveAddress(addr) {
    if (addr === null || addr === undefined) throw new Error('missing address');
    if (typeof addr === 'number') return ptr(addr);
    var s = String(addr).trim();
    var plus = s.indexOf('+');
    if (plus > 0) {
        var base = findModuleBase(s.substring(0, plus));
        if (base === null) throw new Error('module not found: ' + s.substring(0, plus));
        return base.add(parseInt(s.substring(plus + 1), 16) || 0);
    }
    if (s.indexOf('0x') === 0 || s.indexOf('0X') === 0) return ptr(s);
    if (config && config.offsets && config.offsets[s] !== undefined) {
        return resolveAddress(config.offsets[s]);
    }
    var fallback = findModuleBase(config && config.module ? config.module : 'libg.so');
    var off = parseInt(s, 16);
    if (fallback !== null && !isNaN(off)) return fallback.add(off);
    return ptr(s);
}

function describeAddress(addr) {
    var p = resolveAddress(addr);
    var mods = Process.enumerateModules();
    for (var i = 0; i < mods.length; i++) {
        var m = mods[i];
        var base = m.base;
        var size = m.size;
        if (p.compare(base) >= 0 && p.compare(base.add(size)) < 0) {
            return { module: m.name, offset: '0x' + p.sub(base).toString(16), address: p.toString() };
        }
    }
    return { module: null, offset: null, address: p.toString() };
}

// ---------------------------------------------------------------------------
// Tool schemas
// ---------------------------------------------------------------------------

function schema(name, description, properties, required) {
    return {
        type: 'function',
        function: {
            name: name,
            description: description,
            parameters: { type: 'object', properties: properties, required: required || [] }
        }
    };
}

var TOOL_SCHEMAS = [
    schema('list_modules', 'List loaded modules with base address and size.', {}, []),
    schema('module_base', 'Return the base address of a module.', { name: { type: 'string' } }, ['name']),
    schema('resolve', 'Resolve an offset name or module+offset into a module and address.', {
        name: { type: 'string' }, addr: { type: 'string' }
    }, []),
    schema('read', 'Read memory and return hex bytes.', {
        addr: { type: 'string' }, size: { type: 'integer' }
    }, ['addr', 'size']),
    schema('write', 'Write hex bytes into memory.', {
        addr: { type: 'string' }, hex: { type: 'string' }
    }, ['addr', 'hex']),
    schema('read_typed', 'Read a typed value at an address.', {
        addr: { type: 'string' }, type: { type: 'string' }
    }, ['addr', 'type']),
    schema('write_typed', 'Write a typed value at an address.', {
        addr: { type: 'string' }, type: { type: 'string' }, value: { type: 'string' }
    }, ['addr', 'type', 'value']),
    schema('call', 'Call a native function at an address.', {
        addr: { type: 'string' }, ret: { type: 'string' },
        args: { type: 'array', items: { type: 'object', properties: { t: { type: 'string' }, v: { type: 'string' } }, required: ['t', 'v'] } }
    }, ['addr', 'ret']),
    schema('scan', 'Scan memory for an AOB pattern such as "12 34 ?? 56".', {
        pattern: { type: 'string' }, module: { type: 'string' }, limit: { type: 'integer' }
    }, ['pattern']),
    schema('offsets', 'Return the offset table, optionally merging new entries.', {
        set: { type: 'object' }
    }, []),
    schema('eval', 'Evaluate arbitrary JavaScript in the gadget and return the result.', {
        code: { type: 'string' }
    }, ['code'])
];

var DANGEROUS = { write: true, write_typed: true, call: true, eval: true };

function toolAllowed(name) {
    var mode = toolMode();
    if (mode === 'allow_all') return true;
    if (mode === 'read_only') return !DANGEROUS[name];
    if (mode === 'deny_dangerous') return !DANGEROUS[name];
    return true;
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

function okValue(v) { return { ok: true, data: v }; }
function errValue(msg) { return { ok: false, err: String(msg) }; }

function readTyped(p, type) {
    switch (String(type)) {
        case 'u8': return p.readU8();
        case 'i8': return p.readS8();
        case 'u16': return p.readU16();
        case 'i16': return p.readS16();
        case 'u32': return p.readU32();
        case 'i32': return p.readS32();
        case 'u64': return p.readU64().toString();
        case 'i64': return p.readS64().toString();
        case 'float': return p.readFloat();
        case 'double': return p.readDouble();
        case 'pointer': return p.readPointer().toString();
        case 'utf8': return p.readUtf8String();
        default: throw new Error('unsupported type: ' + type);
    }
}

function writeTyped(p, type, value) {
    switch (String(type)) {
        case 'u8': p.writeU8(Number(value) & 0xFF); return true;
        case 'i8': p.writeS8(Number(value)); return true;
        case 'u16': p.writeU16(Number(value) & 0xFFFF); return true;
        case 'i16': p.writeS16(Number(value)); return true;
        case 'u32': p.writeU32(Number(value) >>> 0); return true;
        case 'i32': p.writeS32(Number(value)); return true;
        case 'u64': p.writeU64(ptr(String(value))); return true;
        case 'i64': p.writeS64(ptr(String(value))); return true;
        case 'float': p.writeFloat(Number(value)); return true;
        case 'double': p.writeDouble(Number(value)); return true;
        case 'pointer': p.writePointer(resolveAddress(value)); return true;
        case 'utf8': p.writeUtf8String(String(value)); return true;
        default: throw new Error('unsupported type: ' + type);
    }
}

var NATIVE_TYPES = {
    void: 'void', int: 'int', uint: 'uint', long: 'long', ulong: 'ulong',
    pointer: 'pointer', int8: 'int8', uint8: 'uint8', int16: 'int16',
    uint16: 'uint16', int32: 'int32', uint32: 'uint32', int64: 'int64',
    uint64: 'uint64', float: 'float', double: 'double', bool: 'bool'
};

function toNativeArg(type, value) {
    var t = NATIVE_TYPES[type];
    if (!t) throw new Error('unsupported arg type: ' + type);
    if (t === 'pointer') {
        return typeof value === 'number' ? ptr(value) : resolveAddress(value);
    }
    if (t === 'float' || t === 'double') return Number(value);
    if (t === 'int64' || t === 'uint64') return ptr(String(value));
    if (t === 'bool') return value ? 1 : 0;
    return Number(value);
}

function executeTool(name, args) {
    if (!toolAllowed(name)) return errValue('tool disabled by tool_mode=' + toolMode());
    args = args || {};
    try {
        switch (name) {
            case 'list_modules': {
                var mods = Process.enumerateModules();
                var list = [];
                for (var i = 0; i < mods.length; i++) {
                    list.push({ name: mods[i].name, base: mods[i].base.toString(), size: mods[i].size });
                }
                return okValue(list);
            }
            case 'module_base': {
                var base = findModuleBase(String(args.name));
                if (base === null) return errValue('module not found: ' + args.name);
                return okValue({ name: args.name, base: base.toString() });
            }
            case 'resolve': {
                var target = args.addr || args.name;
                if (!target) return errValue('name or addr required');
                return okValue(describeAddress(target));
            }
            case 'read': {
                var size = Number(args.size);
                if (!(size > 0) || size > 65536) return errValue('size must be 1..65536');
                var bytes = Memory.readByteArray(resolveAddress(args.addr), size);
                return okValue(bytesToHex(new Uint8Array(bytes)));
            }
            case 'write': {
                var data = hexToBytes(args.hex);
                if (data.length > 65536) return errValue('payload too large');
                Memory.writeByteArray(resolveAddress(args.addr), data);
                return okValue({ written: data.length });
            }
            case 'read_typed':
                return okValue(readTyped(resolveAddress(args.addr), args.type));
            case 'write_typed': {
                var typedOk = writeTyped(resolveAddress(args.addr), args.type, args.value);
                return okValue({ written: typedOk });
            }
            case 'call': {
                var retType = NATIVE_TYPES[args.ret] || 'pointer';
                var argTypes = [];
                var argValues = [];
                var inArgs = args.args || [];
                for (var a = 0; a < inArgs.length; a++) {
                    var at = NATIVE_TYPES[inArgs[a].t] ? inArgs[a].t : 'pointer';
                    argTypes.push(NATIVE_TYPES[at]);
                    argValues.push(toNativeArg(at, inArgs[a].v));
                }
                var fn = new NativeFunction(resolveAddress(args.addr), retType, argTypes);
                var result = fn.apply(null, argValues);
                if (result instanceof NativePointer) result = result.toString();
                return okValue({ result: result });
            }
            case 'scan': {
                var moduleName = args.module || (config && config.module) || null;
                var baseAddr;
                var scanSize;
                var mb = moduleName ? findModuleBase(moduleName) : null;
                if (mb !== null) {
                    var info = null;
                    try { info = Process.findModuleByName(moduleName) || Process.getModuleByName(moduleName); } catch (e) {}
                    baseAddr = mb;
                    scanSize = info ? info.size : 0x1000000;
                } else {
                    var current = Process.enumerateRanges('r--')[0];
                    if (!current) return errValue('no readable range');
                    baseAddr = current.base;
                    scanSize = current.size;
                }
                var limit = Number(args.limit) || 64;
                var hits = Memory.scanSync(baseAddr, scanSize, String(args.pattern));
                var out = [];
                for (var h = 0; h < hits.length && h < limit; h++) {
                    out.push(hits[h].address.toString());
                }
                return okValue({ count: hits.length, hits: out });
            }
            case 'offsets': {
                if (args.set && typeof args.set === 'object') {
                    config.offsets = config.offsets || {};
                    for (var key in args.set) config.offsets[key] = args.set[key];
                    saveConfig();
                }
                return okValue(config.offsets || {});
            }
            case 'eval': {
                var value = (0, eval)(String(args.code));
                if (value instanceof NativePointer) value = value.toString();
                return okValue(typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value);
            }
            default:
                return errValue('unknown tool: ' + name);
        }
    } catch (e) {
        return errValue(e && e.message ? e.message : String(e));
    }
}

// ---------------------------------------------------------------------------
// Model transport (synchronous Java HTTP, called from the JS thread)
// ---------------------------------------------------------------------------

function javaHttp(url, method, body, extraHeaders) {
    var URL = Java.use('java.net.URL');
    var conn = URL.$new(url).openConnection();
    conn.setRequestMethod(method);
    conn.setConnectTimeout(15000);
    conn.setReadTimeout(120000);
    conn.setRequestProperty('Content-Type', 'application/json');
    conn.setRequestProperty('Accept', 'application/json');
    var headers = config && config.headers ? config.headers : {};
    for (var h in headers) conn.setRequestProperty(String(h), String(headers[h]));
    if (extraHeaders) {
        for (var e in extraHeaders) conn.setRequestProperty(String(e), String(extraHeaders[e]));
    }
    if (body !== null && body !== undefined) {
        conn.setDoOutput(true);
        var os = conn.getOutputStream();
        var writer = Java.use('java.io.OutputStreamWriter').$new(os, 'UTF-8');
        writer.write(body);
        writer.flush();
        writer.close();
    }
    var code = conn.getResponseCode();
    var stream = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
    var text = '';
    if (stream !== null) {
        var reader = Java.use('java.io.BufferedReader').$new(
            Java.use('java.io.InputStreamReader').$new(stream, 'UTF-8'));
        while (true) {
            var line = reader.readLine();
            if (line === null) break;
            text += line;
        }
        reader.close();
    }
    conn.disconnect();
    return { code: code, text: text };
}

function callModel(messages) {
    var base = String(config.base_url || '').replace(/\/+$/, '');
    var path = config.chat_path || '/chat/completions';
    var payload = {
        model: config.model,
        messages: messages,
        temperature: Number(config.temperature),
        tools: TOOL_SCHEMAS,
        tool_choice: 'auto'
    };
    var headers = {};
    if (config.api_key) headers['Authorization'] = 'Bearer ' + config.api_key;
    var res = javaHttp(base + path, 'POST', JSON.stringify(payload), headers);
    if (res.code < 200 || res.code >= 300) {
        throw new Error('model HTTP ' + res.code + ': ' + res.text.substring(0, 500));
    }
    return JSON.parse(res.text);
}

// ---------------------------------------------------------------------------
// Agent loop (one run at a time, shared by HTTP and the file bridge)
// ---------------------------------------------------------------------------

function writeFileState(run) {
    if (!run) return;
    var snapshot = {
        id: run.externalId,
        status: run.status,
        steps: run.steps,
        transcript: run.transcript,
        answer: run.answer || '',
        error: run.error || undefined
    };
    fileWrite(STATE_PATH, JSON.stringify(snapshot, null, 2));
}

function finishRun(run, status, error) {
    run.status = status;
    run.error = error || null;
    activeRun = null;
    writeFileState(run);
    console.log('[uai] run ' + run.externalId + ' ' + status + (error ? ' (' + error + ')' : ''));
}

function agentStep(run) {
    if (!run || run.status !== 'running') return;
    var maxSteps = Number(config.max_steps) || 12;
    if (run.steps >= maxSteps) {
        finishRun(run, 'error', 'max_steps (' + maxSteps + ') reached');
        return;
    }
    try {
        var data = callModel(run.messages);
        var msg = data && data.choices && data.choices[0] ? data.choices[0].message : null;
        if (!msg) throw new Error('empty model response');
        run.steps++;
        var calls = msg.tool_calls || [];
        if (calls.length > 0) {
            run.messages.push({ role: 'assistant', content: msg.content || null, tool_calls: calls });
            for (var i = 0; i < calls.length; i++) {
                var call = calls[i];
                var name = call.function ? call.function.name : '';
                var parsed = {};
                try { parsed = call.function && call.function.arguments ? JSON.parse(call.function.arguments) : {}; } catch (e) { parsed = {}; }
                var result = executeTool(name, parsed);
                var entry = { tool: name, ok: result.ok === true };
                if (!result.ok) entry.err = result.err;
                run.transcript.push(entry);
                run.messages.push({
                    role: 'tool',
                    tool_call_id: call.id,
                    content: JSON.stringify(result.ok ? result.data : { error: result.err })
                });
            }
            writeFileState(run);
            setTimeout(function () { agentStep(run); }, 0);
            return;
        }
        run.answer = typeof msg.content === 'string' ? msg.content : '';
        finishRun(run, 'done', null);
    } catch (e) {
        finishRun(run, 'error', e && e.message ? e.message : String(e));
    }
}

function beginRun(text, externalId, source) {
    if (activeRun !== null) return null;
    var id = 'run-' + uuid();
    var run = {
        id: id,
        externalId: externalId || id,
        source: source || 'http',
        status: 'running',
        steps: 0,
        transcript: [],
        answer: '',
        error: null,
        messages: [
            { role: 'system', content: config.system || DEFAULT_CONFIG.system },
            { role: 'user', content: String(text) }
        ]
    };
    runs[id] = run;
    activeRun = id;
    writeFileState(run);
    console.log('[uai] run ' + run.externalId + ' started via ' + run.source);
    setTimeout(function () { agentStep(run); }, 0);
    return run;
}

// ---------------------------------------------------------------------------
// File bridge for the native in-game menu
// ---------------------------------------------------------------------------

var PROMPT_PATH = '/data/data/com.blazehealth.tracker/files/uai_prompt.json';
var STATE_PATH = '/data/data/com.blazehealth.tracker/files/uai_state.json';
var lastPromptId = null;

function writeIdleState() {
    fileWrite(STATE_PATH, JSON.stringify({
        id: null, status: 'idle', steps: 0, transcript: [], answer: ''
    }, null, 2));
}

function fileBridgeTick() {
    var raw = fileRead(PROMPT_PATH);
    if (raw === null || raw === '') return;
    var prompt;
    try {
        prompt = JSON.parse(raw);
    } catch (e) {
        return;
    }
    if (!prompt || prompt.id === undefined || typeof prompt.text !== 'string') return;
    var pid = String(prompt.id);
    if (pid === lastPromptId) return;
    if (activeRun !== null) return;
    var run = beginRun(prompt.text, pid, 'file');
    if (run !== null) lastPromptId = pid;
}

// ---------------------------------------------------------------------------
// Minimal HTTP/1.1 parsing and routing
// ---------------------------------------------------------------------------

var STATUS_TEXT = { 200: 'OK', 204: 'No Content', 400: 'Bad Request', 404: 'Not Found', 409: 'Conflict', 500: 'Internal Server Error' };

function safeJson(text) {
    try { return JSON.parse(text); } catch (e) { return null; }
}

function parseQuery(query) {
    var out = {};
    if (!query) return out;
    var parts = query.split('&');
    for (var i = 0; i < parts.length; i++) {
        if (!parts[i]) continue;
        var eq = parts[i].indexOf('=');
        var k = eq >= 0 ? parts[i].substring(0, eq) : parts[i];
        var v = eq >= 0 ? parts[i].substring(eq + 1) : '';
        try { out[decodeURIComponent(k)] = decodeURIComponent(v); } catch (e) { out[k] = v; }
    }
    return out;
}

function parseHttp(raw) {
    var sep = raw.indexOf('\r\n\r\n');
    var head = sep >= 0 ? raw.substring(0, sep) : raw;
    var body = sep >= 0 ? raw.substring(sep + 4) : '';
    var lines = head.split('\r\n');
    var first = lines.length > 0 ? lines[0] : '';
    var parts = first.split(' ');
    var method = (parts[0] || 'GET').toUpperCase();
    var target = parts[1] || '/';
    var qpos = target.indexOf('?');
    var path = qpos >= 0 ? target.substring(0, qpos) : target;
    var query = qpos >= 0 ? target.substring(qpos + 1) : '';
    var headers = {};
    for (var i = 1; i < lines.length; i++) {
        var colon = lines[i].indexOf(':');
        if (colon > 0) {
            headers[lines[i].substring(0, colon).trim().toLowerCase()] = lines[i].substring(colon + 1).trim();
        }
    }
    return { method: method, path: path, query: query, headers: headers, body: body };
}

function makeResponse(status, payload) {
    var body = payload === '' || payload === null || payload === undefined ? '' : JSON.stringify(payload);
    var len = body === '' ? 0 : utf8Encode(body).length;
    return 'HTTP/1.1 ' + status + ' ' + (STATUS_TEXT[status] || 'OK') + '\r\n' +
        'Content-Type: application/json; charset=utf-8\r\n' +
        'Access-Control-Allow-Origin: *\r\n' +
        'Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n' +
        'Access-Control-Allow-Headers: Content-Type, Authorization\r\n' +
        'Access-Control-Max-Age: 86400\r\n' +
        'Content-Length: ' + len + '\r\n' +
        'Connection: close\r\n' +
        '\r\n' + body;
}

function route(method, path, query, bodyText) {
    if (method === 'OPTIONS') return { status: 204, payload: '' };

    if (method === 'GET' && path === '/ping') {
        return { status: 200, payload: { ok: true, pid: Process.id, version: VERSION } };
    }

    if (method === 'GET' && path === '/state') {
        var q = parseQuery(query);
        var run = q.id ? runs[q.id] : (activeRun ? runs[activeRun] : null);
        if (!run) {
            return { status: 200, payload: { status: 'idle', steps: 0, transcript: [], answer: '' } };
        }
        var state = {
            status: run.status,
            steps: run.steps,
            transcript: run.transcript,
            answer: run.answer || ''
        };
        if (run.error) state.error = run.error;
        return { status: 200, payload: state };
    }

    if (method === 'POST' && path === '/prompt') {
        var promptBody = safeJson(bodyText);
        if (!promptBody || typeof promptBody.text !== 'string' || promptBody.text.trim() === '') {
            return { status: 400, payload: { error: 'text required' } };
        }
        if (activeRun !== null) return { status: 200, payload: { error: 'busy' } };
        var httpRun = beginRun(promptBody.text, null, 'http');
        return { status: 200, payload: { id: httpRun.id } };
    }

    if (method === 'POST' && path === '/config') {
        var patch = safeJson(bodyText);
        if (!patch || typeof patch !== 'object') {
            return { status: 400, payload: { error: 'invalid json' } };
        }
        var allowed = ['base_url', 'api_key', 'model', 'tool_mode', 'chat_path', 'headers', 'system', 'max_steps', 'temperature', 'module', 'offsets'];
        for (var i = 0; i < allowed.length; i++) {
            var key = allowed[i];
            if (patch[key] !== undefined) config[key] = patch[key];
        }
        saveConfig();
        config = loadConfig();
        return { status: 200, payload: { ok: true } };
    }

    return { status: 404, payload: { error: 'not found' } };
}

function handleRaw(raw) {
    try {
        var req = parseHttp(raw);
        var result = route(req.method, req.path, req.query, req.body);
        return makeResponse(result.status, result.payload);
    } catch (e) {
        return makeResponse(500, { error: e && e.message ? e.message : String(e) });
    }
}

// Drain requests queued by the Java accept thread on the JS thread.
function drainIncoming() {
    if (!incoming) return;
    while (true) {
        var item = null;
        try { item = incoming.poll(); } catch (e) { break; }
        if (item === null || item === undefined) break;
        var text = item.toString();
        var nul = text.indexOf('\u0000');
        var requestId = nul >= 0 ? text.substring(0, nul) : '';
        var raw = nul >= 0 ? text.substring(nul + 1) : text;
        var response = handleRaw(raw);
        if (outgoing) outgoing.add(requestId + '\u0000' + response);
    }
}

// ---------------------------------------------------------------------------
// Java loopback HTTP server. The blocking accept() loop lives on a Java
// thread; it only touches Java queues. The JS thread drains them on a timer
// and never blocks on the socket.
// ---------------------------------------------------------------------------

var stopped = false;

function byteBuffer(n) {
    var arr = [];
    for (var i = 0; i < n; i++) arr.push(0);
    return Java.array('byte', arr);
}

function headerEndIndex(bytes) {
    for (var i = 0; i + 3 < bytes.length; i++) {
        if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
    }
    return -1;
}

function readContentLength(bytes, end) {
    var head = utf8Decode(bytes.slice(0, end)).toLowerCase();
    var match = /content-length\s*:\s*(\d+)/.exec(head);
    return match ? parseInt(match[1], 10) : 0;
}

function startJavaServer() {
    try {
        var Queue = Java.use('java.util.concurrent.ConcurrentLinkedQueue');
        incoming = Queue.$new();
        outgoing = Queue.$new();

        var ServerSocket = Java.use('java.net.ServerSocket');
        var InetSocketAddress = Java.use('java.net.InetSocketAddress');
        var AtomicInteger = Java.use('java.util.concurrent.atomic.AtomicInteger');
        var Thread = Java.use('java.lang.Thread');
        var JString = Java.use('java.lang.String');
        var readBuf = byteBuffer(8192);
        var ids = AtomicInteger.$new(0);

        var server = ServerSocket.$new();
        server.setReuseAddress(true);
        server.bind(InetSocketAddress.$new(HOST, PORT), 50);

        var Runnable = Java.use('java.lang.Runnable');
        var suffix = String(Process.id) + '_' + Date.now().toString(36);
        var Impl = Java.registerClass({
            name: 'com.blazehealth.tracker.uai.Server' + suffix,
            implements: [Runnable],
            methods: {
                run: function () {
                    while (!stopped) {
                        var client = null;
                        try {
                            client = server.accept();
                        } catch (acceptError) {
                            continue;
                        }
                        try {
                            client.setSoTimeout(8000);
                            var input = client.getInputStream();
                            var bytes = [];
                            while (true) {
                                var n = input.read(readBuf);
                                if (n <= 0) break;
                                for (var i = 0; i < n; i++) bytes.push(readBuf[i] & 0xff);
                                var end = headerEndIndex(bytes);
                                if (end >= 0) {
                                    var want = end + 4 + readContentLength(bytes, end);
                                    if (bytes.length >= want) break;
                                }
                                if (bytes.length > 262144) break;
                            }
                            var rid = ids.incrementAndGet();
                            var ridText = rid.toString();
                            incoming.add(ridText + '\u0000' + utf8Decode(bytes));

                            var response = null;
                            var deadline = Date.now() + 20000;
                            while (Date.now() < deadline) {
                                var item = outgoing.poll();
                                if (item !== null && item !== undefined) {
                                    var s = item.toString();
                                    var nul = s.indexOf('\u0000');
                                    var gotId = nul >= 0 ? s.substring(0, nul) : '';
                                    if (gotId === ridText) {
                                        response = nul >= 0 ? s.substring(nul + 1) : s;
                                        break;
                                    }
                                    outgoing.add(item);
                                }
                                Thread.sleep(10);
                            }

                            var text = response !== null ? response : makeResponse(500, { error: 'timeout' });
                            var output = client.getOutputStream();
                            output.write(JString.$new(text).getBytes('UTF-8'));
                            output.flush();
                        } catch (connectionError) {
                            // drop the broken connection and keep serving
                        } finally {
                            try { client.close(); } catch (closeError) {}
                        }
                    }
                }
            }
        });

        var thread = Thread.$new(Impl.$new());
        thread.setName('uai-http-' + Process.id);
        thread.start();
        serverStarted = true;
        console.log('[uai] http listening on ' + HOST + ':' + PORT + ' pid=' + Process.id);
    } catch (e) {
        console.log('[uai] http server failed: ' + (e && e.message ? e.message : e));
    }
}

// ---------------------------------------------------------------------------
// In-game UAI panel: a WebView mounted over the game's own decorView.
// Same process, no system overlay bubble. Default hidden; the "AI" button
// toggles it. Every step is guarded so a failed mount never stops the agent.
// ---------------------------------------------------------------------------

var ui = {
    mounting: false,
    mounted: false,
    web: null,
    fab: null,
    activity: null,
    tries: 0
};

function uiFindActivity() {
    try {
        var ActivityThread = Java.use('android.app.ActivityThread');
        var thread = ActivityThread.currentActivityThread();
        if (thread === null || thread === undefined) return null;
        var map = thread.mActivities.value;
        if (map === null || map === undefined) return null;
        var it = map.values().iterator();
        while (it.hasNext()) {
            var record = it.next();
            if (record === null || record === undefined) continue;
            try {
                var f = record.getClass().getDeclaredField('activity');
                f.setAccessible(true);
                var act = f.get(record);
                if (act !== null && act !== undefined) return act;
            } catch (fieldError) {}
        }
    } catch (e) {
        console.log('[uai] ui activity lookup failed: ' + e);
    }
    return null;
}

function uiApply(show) {
    Java.scheduleOnMainThread(function () {
        try {
            if (ui.web !== null) {
                ui.web.setVisibility(show ? 0 : 8);
                if (show) ui.web.requestFocus();
            }
            if (ui.fab !== null) ui.fab.setVisibility(show ? 8 : 0);
        } catch (e) {
            console.log('[uai] ui visibility failed: ' + e);
        }
    });
}

function uiMount() {
    if (ui.mounted || ui.mounting) return;
    var activity = uiFindActivity();
    if (activity === null) return;

    ui.mounting = true;
    ui.activity = activity;
    var suffix = String(Process.id) + '_' + Date.now().toString(36);

    Java.scheduleOnMainThread(function () {
        try {
            var WebView = Java.use('android.webkit.WebView');
            var TextView = Java.use('android.widget.TextView');
            var FrameLayout = Java.use('android.widget.FrameLayout');
            var Gravity = Java.use('android.view.Gravity');
            var GradientDrawable = Java.use('android.graphics.drawable.GradientDrawable');
            var OnClickListener = Java.use('android.view.View$OnClickListener');

            var density = activity.getResources().getDisplayMetrics().density.value;
            var decor = activity.getWindow().getDecorView();
            if (decor === null || decor === undefined) throw new Error('no decorView');

            var web = WebView.$new(activity);
            web.setBackgroundColor((0xFF0B0B10 | 0));
            var st = web.getSettings();
            st.setJavaScriptEnabled(true);
            try { st.setDomStorageEnabled(true); } catch (e0) {}
            try { st.setDatabaseEnabled(true); } catch (e1) {}
            try { st.setAllowFileAccess(true); } catch (e2) {}
            try { st.setAllowFileAccessFromFileURLs(true); } catch (e3) {}
            try { st.setAllowUniversalAccessFromFileURLs(true); } catch (e4) {}
            try { st.setMixedContentMode(0); } catch (e5) {}
            try { st.setSupportZoom(false); } catch (e6) {}
            try { st.setBuiltInZoomControls(false); } catch (e7) {}
            try { st.setDisplayZoomControls(false); } catch (e8) {}
            try { st.setMediaPlaybackRequiresUserGesture(true); } catch (e9) {}

            var Toggle = Java.registerClass({
                name: 'com.blazehealth.tracker.uai.Fab' + suffix,
                implements: [OnClickListener],
                methods: {
                    onClick: function (v) {
                        console.log('[uai] ui toggle tapped');
                        uiApply(true);
                    }
                }
            });

            // Direct bridge when the runtime honours it (needs @JavascriptInterface
            // on the receiving method). Frida cannot add that annotation, so the
            // page also falls back to the document.title channel polled below.
            try {
                var Bridge = Java.registerClass({
                    name: 'com.blazehealth.tracker.uai.Bridge' + suffix,
                    methods: {
                        minimize: function () { uiApply(false); },
                        close: function () { uiApply(false); }
                    }
                });
                web.addJavascriptInterface(Bridge.$new(), 'NBU');
            } catch (bridgeError) {
                console.log('[uai] ui bridge unavailable, title channel only');
            }

            var panelParams = FrameLayout.LayoutParams.$new(-1, -1);
            decor.addView(web, panelParams);
            web.setVisibility(8);
            web.loadUrl('file:///android_asset/uai/index.html');
            ui.web = web;

            var fab = TextView.$new(activity);
            fab.setText('AI');
            fab.setTextSize(13.0);
            fab.setTextColor(-1);
            try { fab.setTypeface(null, 1); } catch (e10) {}
            fab.setGravity(17);
            var bg = GradientDrawable.$new();
            bg.setColor((0x8B5CF6 | 0));
            bg.setCornerRadius(18 * density);
            bg.setStroke(Math.max(1, Math.round(density)), (0xC4B5FD | 0));
            fab.setBackground(bg);
            var padH = Math.round(11 * density);
            var padV = Math.round(6 * density);
            fab.setPadding(padH, padV, padH, padV);
            fab.setOnClickListener(Toggle.$new());

            var fabParams = FrameLayout.LayoutParams.$new(-2, -2);
            fabParams.gravity = Gravity.TOP.value | Gravity.END.value;
            fabParams.topMargin = Math.round(92 * density);
            fabParams.rightMargin = Math.round(12 * density);
            decor.addView(fab, fabParams);
            ui.fab = fab;

            ui.mounted = true;
            ui.mounting = false;
            console.log('[uai] ui mounted over decorView');
        } catch (e) {
            ui.mounting = false;
            console.log('[uai] ui mount failed: ' + (e && e.message ? e.message : e));
        }
    });
}

function uiPollTitle() {
    if (!ui.mounted) return;
    Java.scheduleOnMainThread(function () {
        try {
            var web = ui.web;
            if (web === null || web === undefined) return;
            if (web.getVisibility() !== 0) return;
            var t = web.getTitle();
            if (t !== null && t !== undefined && t.indexOf('NBU:') === 0) {
                var kind = t.substring(4);
                web.loadUrl("javascript:(function(){document.title='UAI';})()");
                uiApply(false);
                console.log('[uai] ui ' + kind);
            }
        } catch (e) {}
    });
    setTimeout(uiPollTitle, 250);
}

function uiTryMount() {
    if (ui.mounted || ui.mounting) return;
    if (!Java.available) {
        if (++ui.tries < 60) setTimeout(uiTryMount, 1000);
        return;
    }
    Java.perform(function () {
        try {
            uiMount();
        } catch (e) {
            console.log('[uai] ui mount error: ' + e);
        }
    });
    if (!ui.mounted && !ui.mounting && ++ui.tries < 40) setTimeout(uiTryMount, 1500);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function boot() {
    console.log('[uai] boot pid=' + Process.id + ' version=' + VERSION);
    config = loadConfig();
    writeIdleState();
    setInterval(fileBridgeTick, 300);

    if (Java.available) {
        Java.perform(startJavaServer);
        setInterval(drainIncoming, 25);
        setTimeout(uiTryMount, 1500);
        setTimeout(uiPollTitle, 2500);
    } else {
        var waitForJava = function () {
            if (!Java.available) {
                setTimeout(waitForJava, 200);
                return;
            }
            Java.perform(startJavaServer);
            setInterval(drainIncoming, 25);
            setTimeout(uiTryMount, 1500);
        setTimeout(uiPollTitle, 2500);
        };
        setTimeout(waitForJava, 200);
    }
}

boot();
