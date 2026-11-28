// Run against an installed Chromium browser. No driver, npm packages or external server.
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {readFile,writeFile,mkdir,mkdtemp,readdir} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';

const root=fileURLToPath(new URL('../../',import.meta.url));
const evidence=path.join(root,'viewer/build');
const realPath='engine/build/reproducibility/replay-1.jsonl';
const examplePath='contracts/examples/sample_replay.jsonl';
const real=(await readFile(path.join(root,realPath),'utf8')).trim().split('\n').map(JSON.parse);
const frames=real.slice(1,-1), last=frames.length-1, header=real[0];
const browser=process.env.VIEWER_BROWSER || [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium','/usr/bin/google-chrome'
].find(existsSync);
assert(browser,'Set VIEWER_BROWSER to a Chromium executable');
await mkdir(evidence,{recursive:true});
const run=await mkdtemp(path.join(evidence,'analysis-'));
const fixture=spawnSync(path.join(root,process.platform==='win32'?'.venv/Scripts/python.exe':'.venv/bin/python'),['-B','-c',[
    'import sys, threading',
    'from evolver.mock_server import server',
    'from evolver.cli import main',
    'with server() as mock:',
    '    thread = threading.Thread(target=mock.serve_forever, daemon=True)',
    '    thread.start()',
    '    try:',
    '        code = main(["--mutator","hybrid","--llm-base-url",f"http://127.0.0.1:{mock.server_port}/v1","--llm-model","browser-mock","--out-dir",sys.argv[1],"--generations","3","--seeds-per-gen","2","--rules-param","max_ticks=25","--run-id","viewer_mock"])',
    '    finally:',
    '        mock.shutdown()',
    '    sys.exit(code)'
].join('\n'),run],{cwd:root,encoding:'utf8',env:{...process.env,LLM_API_KEY:'',LLM_MAX_TOTAL_TOKENS:'100000',PYTHONIOENCODING:'utf-8'}});
assert.equal(fixture.status,0,fixture.stderr);
const stats=JSON.parse(await readFile(path.join(run,'generation_stats.json'),'utf8'));
const sampleStats='contracts/examples/sample_generation_stats.json';
let missing=false, missingStrategy=null;
const server=createServer(async(req,res)=>{
    const pathname=new URL(req.url,'http://localhost').pathname;
    // Mirror the directory listings of the documented python -m http.server workflow.
    const directory = pathname.startsWith('/fixture/') ? path.join(run,pathname.slice(9)) : path.join(root,pathname.slice(1));
    if (pathname.endsWith('/') && pathname!=='/viewer/' &&
        (['/','/contracts/examples/','/engine/','/engine/build/','/engine/build/reproducibility/'].includes(pathname) ||
         /^\/fixture\/(?:replays\/|gen_\d+\/(?:strategies\/)?)?$/.test(pathname))) {
        const entries=await readdir(directory,{withFileTypes:true});
        const names=entries.filter(f=>pathname+f.name!==missingStrategy && !(missing && pathname+f.name==='/'+realPath))
            .map(f=>encodeURIComponent(f.name)+(f.isDirectory()?'/':''));
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end('<title>Directory listing for '+pathname+
            '</title>'+names.map(n=>'<a href="'+n+'">'+n+'</a>').join(''));
        return;
    }
    const name=pathname==='/viewer/' ? 'viewer/index.html' : pathname.slice(1);
    const permitted=/^viewer\/(?:index\.html|[\w-]+\.css|src\/[\w-]+\.js)$/.test(name)
        || [realPath,examplePath,sampleStats,'contracts/replay_frame.schema.json','contracts/generation_stats.schema.json'].includes(name)
        || /^fixture\/(?:generation_stats\.json|gen_\d+\/strategies\/slot_\d+\.json|replays\/gen_\d+\.jsonl)$/.test(name);
    if (!permitted || pathname===missingStrategy || (missing && name===realPath)) {res.writeHead(404).end();return;}
    try {
        const data=await readFile(name.startsWith('fixture/') ? path.join(run,name.slice(8)) : path.join(root,name));
        const types={'.js':'text/javascript','.html':'text/html','.css':'text/css','.json':'application/json'};
        res.writeHead(200,{'Link':'<./>; rel="index"','Content-Type':(types[path.extname(name)]||'text/plain')+'; charset=utf-8','Cache-Control':'no-store'}).end(data);
    } catch {res.writeHead(404).end();}
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const url='http://127.0.0.1:'+server.address().port+'/viewer/';
// The test owns this isolated browser profile under the ignored build directory.
const proc=spawn(browser,['--headless','--disable-background-networking','--no-first-run','--no-default-browser-check',
    '--remote-debugging-pipe','--user-data-dir='+path.join(evidence,'test-profile'),'about:blank'],
    {stdio:['ignore','ignore','ignore','pipe','pipe'],windowsHide:true});
const errors=[], pending=new Map();
let session, serial=0, buffer=Buffer.alloc(0);
proc.stdio[4].on('data',chunk=>{
    buffer=Buffer.concat([buffer,chunk]);
    let end;
    while ((end=buffer.indexOf(0))>=0) {
        const m=JSON.parse(buffer.subarray(0,end).toString());
        buffer=buffer.subarray(end+1);
        if (m.id && pending.has(m.id)) {pending.get(m.id)(m);pending.delete(m.id);}
        if (m.method==='Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text);
        if (m.method==='Runtime.consoleAPICalled' && m.params.type==='error') errors.push(JSON.stringify(m.params.args));
        if (m.method==='Log.entryAdded' && m.params.entry.level==='error') errors.push({url:m.params.entry.url,message:m.params.entry.text});
    }
});
function send(method,params={},sessionId=session) {
    const id=++serial;
    return new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout '+method));},12000);
        pending.set(id,m=>{clearTimeout(timeout);m.error?reject(Error(m.error.message)):resolve(m.result);});
        proc.stdio[3].write(JSON.stringify({id,method,params,sessionId:sessionId??undefined})+'\0');
    });
}
async function evaluate(expression) {
    const {result,exceptionDetails}=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description||exceptionDetails.text);
    return result.value;
}
async function until(expression) {
    for(let i=0;i<150;i++) {if(await evaluate(expression))return;await sleep(30);}
    throw Error('UI timeout: '+expression+' / '+await evaluate("document.querySelector('#status')?.textContent"));
}
const el=id=>'document.getElementById('+JSON.stringify(id)+')';
const click=id=>evaluate(el(id)+'.click()');
const content=id=>evaluate(el(id)+'.innerText');
const seek=t=>evaluate(el('timeline')+'.value='+t+';'+el('timeline')+'.dispatchEvent(new Event("input"))');
async function key(key,code=key) {
    await send('Input.dispatchKeyEvent',{type:'keyDown',key,code});
    await send('Input.dispatchKeyEvent',{type:'keyUp',key,code});
}
async function snap(name) {
    const {data}=await send('Page.captureScreenshot',{format:'png'});
    await writeFile(path.join(evidence,name),Buffer.from(data,'base64'));
}
async function metrics(width,height,deviceScaleFactor) {
    await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor,mobile:false});
    await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
}
async function fileInput(filename) {
    const {root:{nodeId}}=await send('DOM.getDocument');
    const {nodeId:input}=await send('DOM.querySelector',{nodeId,selector:'#file'});
    await send('DOM.setFileInputFiles',{nodeId:input,files:[filename]});
}
async function changeLayer(layer) {
    const canvas=el('map');
    return evaluate('(()=>{const before='+canvas+'.toDataURL();const b=document.querySelector(\'[data-layer="'+layer+'"]\');b.click();const after='+canvas+'.toDataURL();b.click();return before!==after})()');
}
try {
    const version=await send('Browser.getVersion');
    const {targetId}=await send('Target.createTarget',{url:'about:blank'});
    ({sessionId:session}=await send('Target.attachToTarget',{targetId,flatten:true}));
    await Promise.all(['Page.enable','Runtime.enable','Log.enable','DOM.enable'].map(m=>send(m)));
    await metrics(1280,800,1);
    await send('Page.navigate',{url:url+'?replay=../'+realPath});
    await until(el('status')+'?.textContent.includes("'+frames.length+' 帧")');
    assert.equal(await content('seed'),String(header.seed));
    assert.equal(await evaluate('document.documentElement.scrollHeight<=800 && document.documentElement.scrollWidth<=1280'),true);
    await key('ArrowRight');assert.equal(await content('tick'),'1');
    await key('ArrowLeft');assert.equal(await content('tick'),'0');
    await key('End');assert.equal(await content('tick'),String(last));
    await key('Home');assert.equal(await content('tick'),'0');
    for (const speed of [1,2,5,10,20]) {
        await seek(0);
        await evaluate('document.querySelector(\'[data-speed="'+speed+'"]\').click()');
        await evaluate(`document.querySelector('[data-speed="${speed}"]').focus()`);
        await key(' ','Space');
        await sleep(340);
        await key(' ','Space');
        const at=Number(await content('tick'));
        assert(at>=1 && at<last,'speed '+speed+' / tick '+at);
        if(speed===20)assert(at>=12,'20x advances multiple ticks per display interval');
        await sleep(80);
        assert.equal(Number(await content('tick')),at,'pause');
    }
    await seek(last-1);await click('play');
    await until(el('tick')+'.textContent==="'+last+'" && '+el('play')+'.textContent.includes("播放")');
    await seek(0);
    const u=frames[0].units[0];
    const coords=await evaluate('(()=>{const b='+el('map')+'.getBoundingClientRect();const c=Math.min((b.width-38)/'+header.rules_params.map_width+', (b.height-32)/'+header.rules_params.map_height+');return {x:b.x+(b.width-'+header.rules_params.map_width+'*c)/2+10+('+u.x+'+.5)*c,y:b.y+(b.height-'+header.rules_params.map_height+'*c)/2+7+('+u.y+'+.5)*c}})()');
    await send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...coords});
    await send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...coords});
    assert((await content('inspector')).includes(u.matched_rule_id));
    await click('next');
    const tracked=frames[1].units.find(a=>a.id===u.id);
    assert((await content('inspector')).includes(tracked.matched_rule_id));
    assert(await changeLayer('ranges'));assert(await changeLayer('regen'));
    const birth=frames.find(f=>f.events.some(e=>e.type==='REPRODUCE'));
    await seek(birth.tick);
    const child=birth.events.find(e=>e.type==='REPRODUCE').child_id;
    await evaluate('document.querySelector(\'#events [data-unit-id="'+child+'"]\').click()');
    assert((await content('inspector')).includes('__newborn__'));
    await click('back');assert((await content('inspector')).includes('尚未出生'));
    const broadcast=frames.find(f=>f.signals.length);
    await seek(broadcast.tick);
    assert(await changeLayer('signals'));
    await snap('battlefield.png');
    for(const type of ['ATTACK','KILL','REPRODUCE','STARVE']) {
        const f=frames.find(f=>f.events.some(e=>e.type===type));
        await seek(f.tick);assert(await changeLayer('events'),type);
        if(type==='KILL'||type==='STARVE'){
            const e=f.events.find(e=>e.type===type);
            const id=e.victim_id??e.unit_id;
            await evaluate('document.querySelector(\'#events [data-unit-id="'+id+'"]\').click()');
            assert((await content('inspector')).includes(type==='KILL'?'阵亡':'饥饿死亡'));
            if(type==='KILL')await snap('combat.png');
        }
    }
    await click('insight-tab');
    assert.equal(await evaluate('document.querySelectorAll(".vp-heat-grid > *").length'),16*header.factions.length);
    assert((await content('insights')).includes(String(real.at(-1).rankings[0].score)));
    await snap('insights.png');
    await click('live-tab');
    const at=await content('tick');
    await evaluate(`(()=>{const dt=new DataTransfer();dt.items.add(new File(['{bad'], 'bad.jsonl'));window.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:dt}))})()`);
    await until(el('status')+'.classList.contains("error")');
    assert.equal(await content('tick'),at);
    await fileInput(path.join(root,examplePath));
    await until(el('status')+'.textContent.includes("sample_replay.jsonl")');
    assert.equal(await evaluate(el('timeline')+'.max'),'0');
    await evaluate(`(async()=>{const text=await (await fetch('../${realPath}')).text();const dt=new DataTransfer();dt.items.add(new File([text],'dropped.jsonl'));window.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:dt}))})()`);
    await until(el('status')+'.textContent.includes("dropped.jsonl")');
    await click('demo');await until(el('status')+'.textContent.includes("引擎示例回放")');
    await metrics(390,844,2);
    assert(await evaluate(el('map')+'.width===Math.round('+el('map')+'.getBoundingClientRect().width*2)'));
    assert(await evaluate('document.documentElement.scrollWidth<=390'));
    assert.deepEqual(errors,[],'actual replay console and runtime');
    console.log(version.product+'; actual replay: URL, example, file, drop, 5 speeds, seek/keys, 4 layers, lifecycle, insights, 1280x800 and mobile DPR2 passed; console errors=0, uncaught=0');
    if(process.argv.includes('--long')) {
        await metrics(1280,800,1);
        await fileInput(path.join(evidence,'benchmark/long-1.jsonl'));
        await until(el('status')+'.textContent.includes("5000 帧")');
        assert.equal(await content('dimensions'),'128 × 16');
        assert.equal(await content('seed'),'18446744073709551615');
        await key('End');assert.equal(await content('tick'),'4999');
        assert.equal(await evaluate('document.querySelectorAll("#standings tbody tr").length'),6);
        await click('insight-tab');
        assert.equal(await evaluate('document.querySelectorAll(".vp-heat-grid > *").length'),96);
        await snap('rectangular.png');
        assert.deepEqual(errors,[]);
        console.log('5000-tick real replay: 128x16 board, 6 factions, exact uint64 seed, last frame and 96 heatmap cells passed');
    }
    await metrics(1280,800,1);
    await send('Page.navigate',{url:url+'?replay=../'+realPath+'&stats=../fixture/generation_stats.json'});
    await until(el('overview')+'?.textContent.includes("browser-mock")');
    assert(await evaluate(el('battlefield')+'.hidden'));
    assert((await content('overview')).includes('viewer_mock'));
    const change = (id,value)=>evaluate(el(id)+'.value='+JSON.stringify(value)+';'+el(id)+'.dispatchEvent(new Event("change"))');
    const nodes = () => evaluate('document.querySelectorAll("#curve [role=button]").length');
    assert.equal(await nodes(),9);
    await evaluate('document.querySelector("#legend button").click()');
    assert.equal(await nodes(),6);
    await evaluate('document.querySelector("#legend button").click()');
    const curveBefore=await evaluate('document.querySelector("#curve polyline").getAttribute("points")');
    await change('metric','avg_score');
    assert.notEqual(await evaluate('document.querySelector("#curve polyline").getAttribute("points")'),curveBefore);
    await evaluate('document.querySelectorAll("#curve [role=button]")[2].dispatchEvent(new MouseEvent("click"))');
    assert.equal(await evaluate(el('generation')+'.value'),'2');
    await change('generation','1');
    const index=stats.generations[1].standings.findIndex(r=>r.origin==='llm');
    assert(index>=0);
    await evaluate('document.querySelectorAll("#audit-rows button")['+index+'].click()');
    await until(el('rule-details')+'.textContent.includes("weight")');
    assert.equal(await content('rationale'),stats.generations[1].standings[index].rationale);
    assert((await content('ancestry')).includes(stats.generations[1].standings[index].parent_ids[0]));
    await snap('evolution.png');
    await click('watch');
    await until(el('status')+'.textContent.includes("gen_001.jsonl") && Number('+el('tick')+'.textContent)>0');
    assert(await evaluate(el('evolution')+'.hidden'));
    await click('stats-mode');
    // Reload a partially copied run: the index remains valid while one companion is absent.
    missingStrategy='/fixture/'+stats.generations[1].standings[index].strategy_path;
    await send('Page.navigate',{url:url+'?stats=../fixture/generation_stats.json'});
    await until(el('overview')+'?.textContent.includes("browser-mock")');
    await change('generation','1');
    await evaluate('document.querySelectorAll("#audit-rows button")['+index+'].click()');
    await until(el('rule-details')+'.textContent.includes("已保留概要")');
    assert((await content('diff-summary')).includes('修改'));
    assert.equal((await fetch(new URL(missingStrategy,url))).status,404);
    missingStrategy=null;
    await click('sample-stats');
    await until(el('overview')+'.textContent.includes("sample_offline_run")');
    await change('generation','1');
    await until(el('rule-details')+'.textContent.includes("概要差异")');
    assert((await content('audit-rows')).includes('WARP'));
    await evaluate(`(()=>{const dt=new DataTransfer();dt.items.add(new File(['{bad'], 'bad.json'));window.dispatchEvent(new DragEvent('drop',{dataTransfer:dt}))})()`);
    await until(el('status')+'.classList.contains("error")');
    assert((await content('overview')).includes('sample_offline_run'));
    assert.equal(await evaluate(el('generation')+'.value'),'1');
    await evaluate(`(async()=>{const dt=new DataTransfer();dt.items.add(new File([await (await fetch('../fixture/generation_stats.json')).text()], 'local.json'));window.dispatchEvent(new DragEvent('drop',{dataTransfer:dt}))})()`);
    await until(el('status')+'.textContent.includes("local.json")');
    await change('generation','2');
    await click('watch');
    assert((await content('status')).includes(stats.generations[2].representative_replay));
    assert.deepEqual(errors,[],'analysis console and runtime');
    console.log('Hybrid run: chart, legend, selection, audit, parent and child Diff, autoplay, sample, local and corrupt drop passed; console errors=0, uncaught=0');
    console.log('Validated run: '+run);
    await click('replay-mode');
    missing=true;
    await click('demo');await until(el('status')+'.textContent.includes("已载入契约示例")');
    assert.equal(await evaluate(el('timeline')+'.max'),'0');
    assert.equal((await fetch(new URL('../'+realPath,url))).status,404);
    assert.deepEqual(errors,[], 'including the missing engine fixture');
    console.log('Missing engine file verified (HTTP 404); browser fallback passed; all console errors=0, uncaught=0');
} finally {
    try {await send('Browser.close',{},null);}catch{}
    proc.kill();server.closeAllConnections();server.close();
}
