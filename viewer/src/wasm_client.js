let worker;
const queue = [];
let active;
function finish(error, result) {
    const task = active;
    active = null;
    task.signal?.removeEventListener('abort',task.abort);
    if (error) task.reject(error); else task.resolve(result);
    pump();
}
function pump() {
    if (active || !queue.length) return;
    active = queue.shift();
    try {
        worker ??= new Worker(new URL('./wasm_worker.js',import.meta.url),{type:'module'});
        worker.onmessage = ({data}) => finish(data.error ? new Error(data.error) : null,data.result);
        worker.onerror = event => { worker.terminate(); worker=null; finish(new Error(event.message)); };
        worker.postMessage({operation:active.operation,args:active.args});
    } catch (error) { finish(error); }
}
export function callArena(operation, args, signal) {
    return new Promise((resolve,reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const task={operation,args,signal,resolve,reject};
        task.abort=()=>{
            if (task===active) { worker?.terminate(); worker=null; finish(signal.reason); }
            else { queue.splice(queue.indexOf(task),1); reject(signal.reason); }
        };
        signal?.addEventListener('abort',task.abort,{once:true});
        queue.push(task); pump();
    });
}
// generation is an unbounded JSON integer. Preserve its source spelling through
// editing, migration and sharing on browsers without JSON.rawJSON.
const generationToken=Symbol('generation');
export function parseGeneDocument(text) {
    const doc=JSON.parse(text);
    const genes=Array.isArray(doc?.factions)?doc.factions:[doc];
    if(!genes.some(g=>g && typeof g.generation==='number' && !Number.isSafeInteger(g.generation))) return doc;
    const tokens=/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
    const source=JSON.parse(text.replace(tokens,t=>t.startsWith('"')?t:JSON.stringify(t)));
    genes.forEach((gene,i)=>{
        if(gene && typeof gene.generation==='number' && !Number.isSafeInteger(gene.generation))
            gene[generationToken]=(source.factions?source.factions[i]:source).generation;
    });
    return doc;
}
export function geneJSON(gene,space,original=gene) {
    if(!original[generationToken]) return JSON.stringify(gene,null,space);
    const json=JSON.stringify({...gene,generation:null},null,space);
    return json.replace(/("generation":\s*)null/,(_,key)=>key+original[generationToken]);
}
export function normalizeSeed(seed) {
    if (typeof seed !== 'string' || !/^\d+$/.test(seed)) throw Error('种子应为十进制非负整数');
    const digits=seed.replace(/^0+(?=\d)/,'');
    if (digits.length>20 || BigInt(digits)>0xffffffffffffffffn) throw Error('种子超出 uint64 范围');
    return digits;
}
export function matchArgs(match) {
    const cfg={schema_version:'1.0.0',rules_params:match.rules_params,
        factions:match.factions.map((_,i)=>({strategy_path:'slot_'+i+'.json'}))};
    return [JSON.stringify(cfg),'['+match.factions.map(g=>geneJSON(g)).join(',')+']',normalizeSeed(match.seed)];
}
export function playMatch(match,signal) { return callArena('match',matchArgs(match),signal); }
