import {geneJSON,parseGeneDocument,normalizeSeed} from './wasm_client.js';
const limit = 256*1024;
export async function encodeMatch(match) {
    const packedGenes=match.factions.map(g=>geneJSON(g)).join(',');
    const bytes=new TextEncoder().encode('{"seed":'+JSON.stringify(normalizeSeed(match.seed))+',"rules_params":'+
        JSON.stringify(match.rules_params)+',"factions":['+packedGenes+']}');
    if (bytes.length>limit) throw new Error('分享数据超过 256 KiB');
    const packed = new Uint8Array(await new Response(new Blob([bytes]).stream()
        .pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    return btoa(Array.from(packed,b=>String.fromCharCode(b)).join('')).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}
export async function decodeMatch(payload) {
    if (!/^[A-Za-z0-9_-]+$/.test(payload) || payload.length>2*limit) throw new Error('分享编码无效');
    const raw=Uint8Array.from(atob(payload.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
    const reader=new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    const parts=[]; let size=0;
    for (;;) {
        const {done,value}=await reader.read();
        if (done) break;
        size+=value.length;
        if (size>limit) { await reader.cancel(); throw new Error('解压数据超过 256 KiB'); }
        parts.push(value);
    }
    const match=parseGeneDocument(await new Blob(parts).text());
    match.seed=normalizeSeed(match.seed);
    if (!Array.isArray(match.factions) || match.factions.length<2 || match.factions.length>6 || !match.rules_params)
        throw new Error('对局分享字段无效');
    return match;
}
function lzw(pixels) {
    const bytes=[], dictionary=new Map();
    let bits=9,next=258,buffer=0,used=0;
    function emit(code) {
        buffer |= code<<used; used+=bits;
        while (used>=8) { bytes.push(buffer&255); buffer>>>=8; used-=8; }
    }
    emit(256);
    let prefix=pixels[0];
    for(let i=1;i<pixels.length;i++) {
        const suffix=pixels[i], key=prefix*256+suffix;
        if(dictionary.has(key)) { prefix=dictionary.get(key); continue; }
        emit(prefix);
        if (next<4096) {
            dictionary.set(key,next++);
            if(next>(1<<bits) && bits<12) bits++;
        } else { emit(256); dictionary.clear(); bits=9; next=258; }
        prefix=suffix;
    }
    emit(prefix);
    if(next===(1<<bits) && bits<12) bits++;
    emit(257); if(used) bytes.push(buffer&255);
    return bytes;
}
export function encodeGif(width,height,frames,fps=10) {
    if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width>65535||height>65535||
       !Number.isFinite(fps)||fps<=0) throw new Error('GIF 尺寸或帧率无效');
    const parts=[], head=[...new TextEncoder().encode('GIF89a')];
    const word=n=>[n&255,n>>>8];
    head.push(...word(width),...word(height),247,0,0);
    for(let n=0;n<256;n++) head.push(Math.round((n>>>5)*255/7),Math.round(((n>>>2)&7)*255/7),(n&3)*85);
    head.push(33,255,11,...new TextEncoder().encode('NETSCAPE2.0'),3,1,0,0,0);
    parts.push(Uint8Array.from(head));
    for(const rgba of frames) {
        if(rgba.length!==width*height*4) throw new Error('GIF 帧尺寸不一致');
        const indexed=new Uint8Array(width*height);
        for(let i=0;i<indexed.length;i++) indexed[i]=(rgba[4*i]&224)|((rgba[4*i+1]>>>3)&28)|(rgba[4*i+2]>>>6);
        const coded=lzw(indexed), frame=[33,249,4,0,...word(Math.max(1,Math.round(100/fps))),0,0,44,0,0,0,0,...word(width),...word(height),0,8];
        for(let i=0;i<coded.length;i+=255) frame.push(Math.min(255,coded.length-i),...coded.slice(i,i+255));
        frame.push(0); parts.push(Uint8Array.from(frame));
    }
    if(parts.length===1) throw new Error('请选择至少一帧');
    parts.push(Uint8Array.of(59)); return new Blob(parts,{type:'image/gif'});
}
export function download(blob,name) {
    const url=URL.createObjectURL(blob), a=document.createElement('a');
    a.href=url; a.download=name; a.click(); setTimeout(()=>URL.revokeObjectURL(url),30000);
}
