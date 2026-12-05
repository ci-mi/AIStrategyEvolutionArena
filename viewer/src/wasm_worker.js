import createArena from '../wasm/arena_sim.js';
const ready = createArena();
self.onmessage = async ({data}) => {
    try {
        const wasm = await ready;
        self.postMessage({result:wasm.callArena(data.operation,...data.args)});
    } catch (error) { self.postMessage({error:error.message}); }
};
