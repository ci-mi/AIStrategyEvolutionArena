import {callArena, matchArgs, geneJSON, parseGeneDocument} from './wasm_client.js';
import {request,studioOnline} from './studio_view.js';
import {download} from './share_gif.js';

const $ = id => document.getElementById(id);
const key = 'arena.ladder.v1';
const scale = 1000000000000n;
function expFixed(x) {
    // x = ln(10) * rating difference / 400. Range reduction before Taylor expansion.
    if (x < 0n) return scale * scale / expFixed(-x);
    if (x > scale) { const half=expFixed(x/2n); return half*half/scale; }
    let term=scale, sum=term;
    for (let i=1n;term;i++) { term=term*x/(scale*i); sum+=term; }
    return sum;
}
export function updateElo(scores,ranks) {
    const delta=scores.map(()=>0n);
    for(let i=0;i<scores.length;i++) for(let j=i+1;j<scores.length;j++) {
        const odds=expFixed(BigInt(scores[j]-scores[i])*2302585092994n/40000n);
        const expected=scale*scale/(scale+odds);
        const actual=ranks[i]===ranks[j]?scale/2n:ranks[i]<ranks[j]?scale:0n;
        delta[i]+=actual-expected; delta[j]-=actual-expected;
    }
    const denom=scale*BigInt(scores.length-1);
    return scores.map((score,i)=>Number((BigInt(score)*denom+delta[i]*3200n+denom/2n)/denom));
}
function wilson(w,n) {
    const z=1.96, p=w/n, d=1+z*z/n, mid=(p+z*z/(2*n))/d;
    const h=z*Math.sqrt(p*(1-p)/n+z*z/(4*n*n))/d;
    return [Math.max(0,mid-h),Math.min(1,mid+h)];
}
const pct = x => (x*100).toFixed(1)+'%';
function validateRows(rows) {
    if(!Array.isArray(rows)||!rows.every(r=>typeof r.name==='string' && Number.isInteger(r.elo) &&
        Number.isInteger(r.wins)&&Number.isInteger(r.games)&&r.games>0&&r.wins>=0&&r.wins<=r.games))
        throw Error('排行榜 JSON 格式无效');
    return rows;
}
function row(parent,values) {
    const tr=parent.insertRow();
    for(const v of values) tr.insertCell().textContent=v;
}
export function initLadder(pool,current,message) {
    const online=studioOnline();
    let controller, history=[], bosses=[];
    $('ladder-source').textContent=online?'本地工作台持久库':'此浏览器本地存储';
    $('merge-ladder').hidden=!online;
    $('ladder-clear').hidden=online;
    try { history=validateRows(JSON.parse(localStorage.getItem(key)||'[]')); } catch {}
    const localRows=()=>validateRows(JSON.parse(localStorage.getItem(key)||'[]'));
    if(online) history=[];
    function paint() {
        $('ladder-pool').textContent=[...pool.map(g=>g.name),...bosses.map(b=>b.label)].join(' / ');
        $('ladder-bosses').replaceChildren(...bosses.map(b=>{
            const button=document.createElement('button');
            button.textContent='移除 '+b.label;button.title=b.note;
            button.onclick=async()=>{try {await request('ladder/bosses/'+b.id,undefined,'DELETE');await refresh();}
                catch(e){message(e.message);}};
            return button;
        }));
        $('ladder-board').replaceChildren();
        for(const r of [...history].sort((a,b)=>b.elo-a.elo))
            row($('ladder-board'),[r.name,(r.elo/100).toFixed(2),r.wins+'/'+r.games,pct(r.wins/r.games),wilson(r.wins,r.games).map(pct).join(' – ')]);
    }
    async function refresh() {
        if(!online) return;
        const data=await request('ladder');
        bosses=data.bosses;history=validateRows(data.entries);paint();
    }
    function completeEntry(r,time) {
        // Historical rows recorded games but omitted the strategy version and completion time.
        let count=r.opponents??null;
        if(count===null) for(let n=1;n<=Math.min(500,r.games);n++) {
            if(3*(n+Math.ceil(n/5))===r.games) {count=n;break;}
        }
        return {name:r.name,version:r.version??'unknown',elo:r.elo,wins:r.wins,games:r.games,
            win_rate:r.wins/r.games,ci95:wilson(r.wins,r.games),opponents:count,timestamp:r.timestamp??time};
    }
    async function upload(rows) {
        for(const entry of rows) await request('ladder/entries',JSON.stringify(entry));
        await refresh();
    }
    $('merge-ladder').onclick=async()=>{try {
        const time=new Date().toISOString(), rows=localRows().map(r=>completeEntry(r,time));
        localStorage.setItem(key,JSON.stringify(rows));
        await upload(rows);message('已合并 '+rows.length+' 条浏览器记录');
    } catch(e) {message(e.message);}};
    const save=()=>{localStorage.setItem(key,JSON.stringify(history));paint();};
    paint();
    async function importPool(files) {
        const entries=await Promise.all(Array.from(files).filter(f=>f.name.endsWith('.json')).map(async file=>{
            const raw=await file.text();
            return {path:file.webkitRelativePath||file.name, raw, doc:parseGeneDocument(raw)};
        }));
        const reports=entries.filter(e=>Array.isArray(e.doc.hall_of_fame));
        let genes=entries.filter(e=>Array.isArray(e.doc.rules));
        if(reports.length) genes=await Promise.all(reports.flatMap(({doc,path})=>doc.hall_of_fame.map(async r=>{
            const full=path.slice(0,path.lastIndexOf('/')+1)+r.strategy_path;
            const hit=entries.find(e=>e.path===full && e.doc.id===r.strategy_id)??genes.find(e=>e.doc.id===r.strategy_id);
            if(!hit) throw Error('请同时选择名人堂策略文件 '+r.strategy_path);
            const sorted=(k,v)=>v && typeof v==='object' && !Array.isArray(v)?
                Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v;
            const raw=new TextEncoder().encode(JSON.stringify(hit.doc.rules,sorted));
            const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',raw));
            if(Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('')!==r.strategy_sha256)
                throw Error('名人堂规则摘要不符 '+r.strategy_path);
            return hit;
        })));
        for(const {raw} of genes) await callArena('validate',[raw]);
        for(const {doc} of genes) if(!pool.some(g=>geneJSON(g)===geneJSON(doc))) pool.push(doc);
        paint();
    }
    paint();
    for(const id of ['ladder-files','ladder-dir']) $(id).onchange=()=>importPool($(id).files).catch(e=>message(e.message));
    $('ladder-pane').ondrop=e=>{if([...e.dataTransfer.files].some(f=>f.name.toLowerCase().endsWith('.arena.json'))) return;
        e.preventDefault();e.stopPropagation();importPool(e.dataTransfer.files).catch(err=>message(err.message));};
    $('ladder-pane').ondragover=e=>e.preventDefault();
    $('ladder-import').onchange=async()=>{try{const rows=validateRows(JSON.parse(await $('ladder-import').files[0].text()));
        if(online) await upload(rows.map(r=>completeEntry(r,new Date().toISOString())));else {history=rows;save();}}catch(e){message(e.message);}};
    $('ladder-export').onclick=()=>download(new Blob([JSON.stringify(history,null,2)],{type:'application/json'}),'ladder.json');
    $('ladder-clear').onclick=()=>{history=[];save();};
    $('ladder-stop').onclick=()=>controller?.abort();
    $('ladder-run').onclick=async()=>{
        controller=new AbortController();$('ladder-run').disabled=true;
        try {
            await refresh();
            const genes=[await current(controller.signal),...pool,...bosses.map(b=>b.strategy)], scores=genes.map(()=>150000), details=$('ladder-results');
            let games=0,wins=0;
            details.replaceChildren();
            async function series(slots,seeds,label) {
                const args=matchArgs({factions:slots.map(i=>genes[i]),rules_params:{},seed:'0'});
                args[2]=JSON.stringify(seeds);
                const summaries=await callArena('batch',args,controller.signal);
                let won=0;
                for(const raw of summaries) {
                    const ranks=[]; for(const r of JSON.parse(raw).rankings) ranks[r.faction_index]=r.rank;
                    if(ranks[0]===1 && ranks.filter(n=>n===1).length===1) won++;
                    updateElo(slots.map(i=>scores[i]),ranks).forEach((v,i)=>{scores[slots[i]]=v;});
                }
                games+=seeds.length;wins+=won;
                row(details,[label,won+'/'+seeds.length,pct(won/seeds.length),wilson(won,seeds.length).map(pct).join(' – ')]);
                message(games+' 局 / Elo '+(scores[0]/100).toFixed(2)+' / 胜率 '+pct(wins/games));
            }
            for(let i=1;i<genes.length;i++) await series([0,i],['11','23','47'],genes[i].name);
            for(let i=1;i<genes.length;i+=5) await series([0,...genes.slice(i,i+5).map((_,j)=>i+j)],['101','211','307'],'混战 '+i);
            const entry=completeEntry({name:genes[0].name,version:genes[0].schema_version,elo:scores[0],wins,games,
                opponents:genes.length-1},new Date().toISOString());
            if(online) await upload([entry]);else {history.push(entry);save();}
        }catch(e){message(e.message);} finally {$('ladder-run').disabled=false;}
    };
    return refresh;
}
