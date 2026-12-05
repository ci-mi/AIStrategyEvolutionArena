// Marshal JSON on the growable heap. ccall's stack-backed UTF-8 arguments
// are too small for a six-faction match containing full 32-rule strategies.
Module['callArena'] = function (operation, ...inputs) {
    const arity = {validate: 1, migrate: 1, migrateText: 1, match: 3, batch: 3};
    if (inputs.length !== arity[operation]) throw new TypeError('Invalid arena operation or argument count');
    const pointers = [];
    try {
        for (const input of inputs) {
            if (typeof input !== 'string' || input.includes('\0')) throw new TypeError('Expected a UTF-8 string');
            const bytes = new TextEncoder().encode(input);
            const ptr = _malloc(bytes.length + 1);
            if (!ptr) throw new Error('Insufficient WASM memory');
            pointers.push(ptr);
            HEAPU8.set(bytes, ptr);
            HEAPU8[ptr + bytes.length] = 0;
        }
        const entry = operation === 'migrateText' ? 'migrate' : operation;
        const result = JSON.parse(UTF8ToString(Module['_arena_' + entry](...pointers)));
        if ('error' in result) throw new Error(result.error);
        if (operation === 'migrate') {
            const doc = JSON.parse(result.result);
            if (!Number.isSafeInteger(doc.generation)) {
                throw new RangeError('generation exceeds the safe integer range; use migrateText');
            }
            return doc;
        }
        return result.result;
    } finally {
        for (const pointer of pointers) _free(pointer);
    }
};
