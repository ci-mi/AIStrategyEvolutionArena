// Run against an installed Chromium browser. No driver, npm packages or external server.
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {readFile,writeFile,mkdir,mkdtemp,readdir} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ruleDiff} from '../src/rule_diff.js';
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
    await metrics(1280,800,2);
    await evaluate('Promise.all(document.getAnimations().map(a=>a.finished.catch(()=>{})))');
    const height=name==='evolution.png' ? await evaluate('document.documentElement.scrollHeight') : 800;
    const {data}=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,
        clip:{x:0,y:0,width:1280,height,scale:1}});
    await writeFile(path.join(evidence,name),Buffer.from(data,'base64'));
    await metrics(1280,800,1);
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
async function checkTypeScale(label) {
    const sizes=await evaluate(`(()=>{
        const elements=[...document.querySelectorAll('body *')];
        const text=elements.filter(e=>e.getClientRects().length && getComputedStyle(e).visibility!=='hidden' &&
            [...e.childNodes].some(n=>n.nodeType===Node.TEXT_NODE && n.textContent.trim()));
        return [...new Set(text.map(e=>parseFloat(getComputedStyle(e).fontSize)))].sort((a,b)=>a-b);
    })()`);
    assert(sizes.length>0 && sizes.length<=4 && sizes.every(n=>[12,14,16,20].includes(n)),label+' sizes: '+sizes);
    assert(!(await evaluate('document.body.innerText')).includes(String.fromCharCode(183)),label+' separator');
    console.log(label+' font sizes (px): '+sizes.join(', '));
}
const chooseFilter=type=>evaluate('document.querySelector("[data-event-filter='+type+']").click()');
const mapImage=()=>evaluate(el('map')+'.toDataURL()');
async function cellPoint(x,y,w=header.rules_params.map_width,h=header.rules_params.map_height) {
    return evaluate(`(()=>{
        const b=document.getElementById('map').getBoundingClientRect();
        const w=${w},h=${h};
        const left=Math.min(29,b.width*.11),top=Math.min(23,b.height*.11);
        const c=Math.min((b.width-left-9)/w,(b.height-top-9)/h);
        return {x:b.x+(b.width-w*c+left-9)/2+(${x}+.5)*c,
                y:b.y+(b.height-h*c+top-9)/2+(${y}+.5)*c};
    })()`);
}
async function clickPoint(point) {
    await send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
    await send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});
}
async function checkInspectorLayout(label) {
    const layout = await evaluate(`(()=>{
        const box=document.querySelector('.vp-rule-box').getBoundingClientRect();
        const host=document.querySelector('#live-view');
        const view=host.getBoundingClientRect();
        return {top:box.top, bottom:box.bottom, viewTop:view.top, viewBottom:view.bottom, scroll:host.scrollTop,
            ids:[...document.querySelectorAll('#standings .vp-id')].map(e=>[e.title,e.scrollWidth,e.clientWidth]),
            page:[document.documentElement.scrollWidth,document.documentElement.scrollHeight]};
    })()`);
    assert(layout.scroll===0 && layout.top>=layout.viewTop && layout.bottom<=layout.viewBottom, label+JSON.stringify(layout));
    assert.deepEqual(layout.page,[1280,800]);
    console.log(label+' rule bottom '+layout.bottom+' / panel bottom '+layout.viewBottom+' CSS px');
    assert(layout.ids.some(([id])=>id==='raider_aggro_v1'));
    assert(layout.ids.every(([,width,space])=>width<=space),JSON.stringify(layout.ids));
}
async function verifyCamera(unit, point) {
    await click('zoom-in'); assert.equal(await content('zoom-reset'),'150%');
    await click('zoom-out'); assert.equal(await content('zoom-reset'),'100%');
    await key('+','Equal'); await key('-','Minus'); await key('=','Equal');
    assert.equal(await content('zoom-reset'),'150%');
    await key('0','Digit0'); assert.equal(await content('zoom-reset'),'100%');
    await send('Input.dispatchMouseEvent',{type:'mouseWheel',deltaX:0,deltaY:-300,...point});
    await until(el('zoom-reset')+'.textContent==="182%"');
    const dx = point.x>360 ? -18 : 18, dy = point.y>370 ? -16 : 16;
    const moved = {x:point.x+dx, y:point.y+dy};
    await send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',buttons:1,...moved});
    assert(await evaluate(el('map')+'.classList.contains("is-dragging")'));
    await send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...moved});
    assert((await content('inspector')).includes('#'+unit.id));
    await click('clear-selection');
    await clickPoint(moved);
    assert((await content('inspector')).includes('#'+unit.id),'panned unit hit');
    await click('clear-selection');
    await send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...moved});
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',buttons:1,x:moved.x+2,y:moved.y});
    assert(!await evaluate(el('map')+'.classList.contains("is-dragging")'));
    await send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x:moved.x+2,y:moved.y});
    assert((await content('inspector')).includes('#'+unit.id),'sub-threshold movement selects unit');
    await click('zoom-reset'); assert.equal(await content('zoom-reset'),'100%');
}
async function checkReports(frame,type) {
    const report=frame.events.find(e=>e.type===type);
    const name=header.factions[report.killer_faction ?? report.faction].strategy_name;
    const host=el('broadcast-overlay');
    assert(await evaluate('!'+host+'.hidden'));
    assert((await content('broadcast-overlay')).includes(name));
    const card=host+'.querySelector("[data-event-type='+type+']")';
    const id=await evaluate(card+'.dataset.unitId');
    const before=await mapImage();
    await evaluate(card+'.focus()');
    assert.notEqual(await mapImage(),before,'focus pings '+type);
    await evaluate(card+'.click()');
    assert((await content('inspector')).includes('#'+id),'report selects #'+id);
    await evaluate('document.querySelector("[data-layer=announcements]").click()');
    assert(await evaluate(host+'.hidden'));
    await evaluate('document.querySelector("[data-layer=announcements]").click()');
    assert(await evaluate('!'+host+'.hidden'));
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
    const coords=await cellPoint(u.x,u.y);
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',...coords});
    const reading=await content('hover-meta');
    assert(reading.includes('矿量') && reading.includes('#'+u.id) && reading.includes('能量 '+u.energy));
    await clickPoint(coords);
    assert((await content('inspector')).includes(u.matched_rule_id));
    await checkInspectorLayout('普通规则');
    await verifyCamera(u,coords);
    await click('clear-selection');
    assert(!await evaluate('!!document.getElementById("clear-selection")'));
    await clickPoint(coords);
    let vacantX=0;
    while(frames[0].units.some(unit=>unit.x===vacantX && unit.y===0)) vacantX++;
    await clickPoint(await cellPoint(vacantX,0));
    assert(!await evaluate('!!document.getElementById("clear-selection")'),'empty cell clears unit');
    await clickPoint(coords);
    await click('next');
    const tracked=frames[1].units.find(a=>a.id===u.id);
    assert((await content('inspector')).includes(tracked.matched_rule_id));
    assert(await changeLayer('ranges'));assert(await changeLayer('regen'));
    const birth=frames.find(f=>f.events.some(e=>e.type==='REPRODUCE'));
    await seek(birth.tick);
    const child=birth.events.find(e=>e.type==='REPRODUCE').child_id;
    await evaluate('document.querySelector(\'#events [data-unit-id="'+child+'"]\').click()');
    assert((await content('inspector')).includes('__newborn__'));
    await checkInspectorLayout('新生单位');
    await click('back');assert((await content('inspector')).includes('尚未出生'));
    const broadcast=frames.find(f=>f.signals.length);
    await seek(broadcast.tick);
    assert(await changeLayer('signals'));
    await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
    assert(await evaluate('matchMedia("(prefers-reduced-motion: reduce)").matches'));
    await seek(broadcast.tick);
    await checkReports(broadcast,'BROADCAST');
    const beforeHighlight=await mapImage();
    const rankButton='document.querySelector("#standings tr[data-faction] button")';
    await evaluate(rankButton+'.click()');
    assert(await evaluate('!!document.querySelector("#standings .is-highlighted")'));
    assert.notEqual(await mapImage(),beforeHighlight,'locked faction changes map');
    await evaluate(rankButton+'.click()');
    assert(!await evaluate('!!document.querySelector("#standings .is-highlighted")'));
    const rowSelector='#events [data-event-type=BROADCAST]';
    const mapBeforeHover=await mapImage();
    const rowCenter=await evaluate(`(()=>{const b=document.querySelector('${rowSelector}').getBoundingClientRect();
        return {x:b.left+b.width/2,y:b.top+b.height/2};})()`);
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',...rowCenter});
    assert.notEqual(await mapImage(),mapBeforeHover,'event row hover pings the board');
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:1});
    assert.equal(await content('hover-meta'),'');
    const beforeFocus=await mapImage();
    await evaluate('document.querySelector("#events [data-unit-id]").focus()');
    assert.notEqual(await mapImage(),beforeFocus,'event row keyboard focus pings the board');
    await evaluate('document.activeElement.blur()');
    assert.equal(await mapImage(),beforeFocus,'losing event focus clears the ping');
    await checkTypeScale('Desktop replay');
    await snap('battlefield.png');

    const attacks=frames.filter(f=>f.events.some(e=>e.type==='ATTACK')).map(f=>f.tick);
    await chooseFilter('ATTACK');
    await seek(0);
    assert(await evaluate(el('prev-event')+'.disabled'));
    const jumpButton = 'document.querySelector("#events [data-jump-tick]")';
    assert.equal(await evaluate(jumpButton+'.dataset.jumpTick'),String(attacks[0]));
    await evaluate(jumpButton+'.click()');
    assert.equal(Number(await content('tick')),attacks[0]);
    await seek(0);
    await click('next-event');assert.equal(Number(await content('tick')),attacks[0]);
    await key(']','BracketRight');assert.equal(Number(await content('tick')),attacks[1]);
    const visibleTypes=await evaluate('[...document.querySelectorAll("#events [data-event-type]")].map(row=>row.dataset.eventType)');
    assert.deepEqual(visibleTypes,frames[attacks[1]].events.filter(e=>e.type==='ATTACK').map(e=>e.type));
    await click('prev-event');assert.equal(Number(await content('tick')),attacks[0]);
    await seek(last);
    assert(await evaluate(el('next-event')+'.disabled'));
    if (last>attacks.at(-1)) {
        assert.equal(await evaluate(jumpButton+'.dataset.jumpTick'),String(attacks.at(-1)));
        await evaluate(jumpButton+'.click()'); assert.equal(Number(await content('tick')),attacks.at(-1));
        await seek(last);
    }
    await key('[','BracketLeft');assert.equal(Number(await content('tick')),attacks.at(-1));
    await chooseFilter('ALL');
    assert(await evaluate(`(()=>{
        const c=document.getElementById('timeline-events');
        return c.getContext('2d').getImageData(0,0,c.width,c.height).data.some((v,i)=>i%4===3 && v>0);
    })()`),'timeline has event marks');
    for(const type of ['ATTACK','KILL','REPRODUCE','STARVE']) {
        const f=frames.find(f=>f.events.some(e=>e.type===type));
        await seek(f.tick);assert(await changeLayer('events'),type);
        if(type==='KILL') await checkReports(f,type);
        if(type==='KILL'||type==='STARVE'){
            const e=f.events.find(e=>e.type===type);
            const id=e.victim_id??e.unit_id;
            await evaluate('document.querySelector(\'#events [data-unit-id="'+id+'"]\').click()');
            assert((await content('inspector')).includes(type==='KILL'?'阵亡':'饥饿死亡'));
            if(type==='KILL') {
                await snap('combat.png');
                for (let i=0;i<3;i++) await click('zoom-in');
                assert.equal(await content('zoom-reset'),'250%');
                const b=await evaluate(el('map')+'.getBoundingClientRect().toJSON()');
                const cx=b.x+(b.width+29-9)/2, cy=b.y+(b.height+23-9)/2;
                // Push the target away from the viewport before invoking event focus.
                const dx=e.x<header.rules_params.map_width/2 ? -b.width : b.width;
                await send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,x:cx,y:cy});
                await send('Input.dispatchMouseEvent',{type:'mouseMoved',buttons:1,x:cx+dx,y:cy});
                await send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x:cx+dx,y:cy});
                await evaluate('document.querySelector("#events [data-event-type=KILL]").click()');
                await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:cx,y:cy});
                assert((await content('hover-meta')).startsWith('('+e.x+', '+e.y+')'),'event focus at viewport center');
                await snap('zoomed.png');
                await click('zoom-reset');
            }
        }
    }
    await click('insight-tab');
    assert.equal(await evaluate('document.querySelectorAll(".vp-heat-grid > *").length'),16*header.factions.length);
    assert((await content('insights')).includes(String(real.at(-1).rankings[0].score)));
    await checkTypeScale('Desktop insights');
    await snap('insights.png');
    await send('Emulation.setEmulatedMedia',{features:[]});
    await click('live-tab');
    const at=await content('tick');
    await evaluate(`(()=>{const dt=new DataTransfer();dt.items.add(new File(['{bad'], 'bad.jsonl'));window.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:dt}))})()`);
    await until(el('status')+'.classList.contains("error")');
    assert.equal(await content('tick'),at);
    await click('zoom-in');
    await fileInput(path.join(root,examplePath));
    await until(el('status')+'.textContent.includes("sample_replay.jsonl")');
    assert.equal(await content('zoom-reset'),'100%');
    assert.equal(await evaluate(el('timeline')+'.max'),'0');
    await evaluate(`(async()=>{const text=await (await fetch('../${realPath}')).text();const dt=new DataTransfer();dt.items.add(new File([text],'dropped.jsonl'));window.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:dt}))})()`);
    await until(el('status')+'.textContent.includes("dropped.jsonl")');
    await click('demo');await until(el('status')+'.textContent.includes("引擎示例回放")');
    await metrics(390,844,2);
    assert(await evaluate(el('map')+'.width===Math.round('+el('map')+'.getBoundingClientRect().width*2)'));
    assert(await evaluate('document.documentElement.scrollWidth<=390'));
    await seek(broadcast.tick);
    await checkTypeScale('Mobile replay DPR2');
    assert(await evaluate('document.documentElement.scrollWidth<=390'));
    assert.deepEqual(errors,[],'actual replay console and runtime');
    console.log(version.product+'; actual replay: URL, example, file, drop, 5 speeds, filtered event jumps, board pings, 5 layers, lifecycle, faction tracking, insights, 1280x800 and mobile DPR2 passed; console errors=0, uncaught=0');
    if(process.argv.includes('--long')) {
        await metrics(1280,800,1);
        await fileInput(path.join(evidence,'benchmark/long-1.jsonl'));
        await until(el('status')+'.textContent.includes("5000 帧")');
        assert.equal(await content('dimensions'),'128 × 16');
        assert.equal(await content('seed'),'18446744073709551615');
        await key('End');assert.equal(await content('tick'),'4999');
        assert.equal(await evaluate('document.querySelectorAll("#standings tbody tr").length'),6);
        const longFrame=JSON.parse((await readFile(path.join(evidence,'benchmark/long-1.jsonl'),'utf8')).trimEnd().split('\n').at(-2));
        const first=longFrame.units[0];
        await clickPoint(await cellPoint(first.x,first.y,128,16));
        assert((await content('inspector')).includes(first.matched_rule_id));
        await evaluate(el('live-view')+'.scrollTo({top:9999,behavior:"instant"})');
        assert(await evaluate('document.querySelector(".vp-rule-box").getBoundingClientRect().bottom<='+el('live-view')+'.getBoundingClientRect().bottom'));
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
    assert.equal(await evaluate(el('metric')+'.options.length'),6);
    const pickMatrix = (gen,slot)=>evaluate(`document.querySelector('[data-matrix-gen="${gen}"][data-matrix-slot="${slot}"]').click()`);
    const selectedRow = (g,s)=>stats.generations[g].standings.find(r=>r.lineage_slot===s);
    const linked = async (g,s) => {
        assert.equal(await evaluate(el('generation')+'.value'),String(g));
        for (const selector of [`#curve [data-gen="${g}"][data-slot="${s}"][aria-pressed=true]`,
            `#audit-rows [data-slot="${s}"][aria-selected=true]`,
            `#evo-matrix [data-matrix-gen="${g}"][data-matrix-slot="${s}"][aria-pressed=true]`])
            assert(await evaluate('!!document.querySelector('+JSON.stringify(selector)+')'),selector);
        assert.equal(await content('rationale'),selectedRow(g,s).rationale);
    };
    const download = async (id,name) => {
        await click(id);
        assert((await content('status')).includes(name));
        for (let i=0;i<100;i++) {
            try {return await readFile(path.join(run,name),'utf8');}
            catch(err) {if(err.code!=='ENOENT')throw err; await sleep(30);}
        }
        throw Error('下载未完成 '+name);
    };
    await send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:run},null);
    for (const [metric,label] of [['win_rate','胜率'],['avg_score','平均分'],['total_kills','总击杀'],
        ['total_harvested','总采集量'],['avg_alive_units','平均存活单位'],['avg_lifespan_ticks','平均寿命']]) {
        await change('metric',metric);
        const value=selectedRow(0,0)[metric];
        const cell=await evaluate('document.querySelector(\'#evo-matrix [data-matrix-gen="0"][data-matrix-slot="0"] strong\').textContent');
        assert(Math.abs(parseFloat(cell)-(metric==='win_rate'?100*value:value))<.051);
        const title=await evaluate('document.querySelector(\'#curve [data-gen="0"][data-slot="0"] title\').textContent');
        assert(title.endsWith(label+' '+cell),title);
    }
    await pickMatrix(2,2); await linked(2,2);
    await change('compare-target','0:0');
    const before=selectedRow(0,0), after=selectedRow(2,2);
    const strategyFile=r=>readFile(path.join(run,r.strategy_path),'utf8').then(JSON.parse);
    const expected=ruleDiff(await strategyFile(before), await strategyFile(after));
    await until(el('diff-summary')+'.textContent.includes("修改 /")');
    assert((await content('diff-summary')).includes(before.strategy_id+' → '+after.strategy_id));
    assert.equal(await evaluate('document.querySelectorAll("#rule-details article").length'),
        expected.added.length+expected.removed.length+expected.modified.length);
    assert((await content('rule-details')).includes((expected.added[0]??expected.removed[0]??expected.modified[0]).id));
    assert.deepEqual(JSON.parse(await download('export-strategy',after.strategy_id+'.json')),await strategyFile(after));
    const md=await download('export-report',stats.run_id+'_report.md');
    assert(md.includes('最终冠军') && md.includes(after.strategy_id) && md.includes('各代排行'));
    await pickMatrix(0,0); assert.equal(await evaluate(el('compare-target')+'.value'),'auto');
    await change('metric','win_rate');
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
    await linked(2,0);
    await change('generation','1');
    const index=stats.generations[1].standings.findIndex(r=>r.origin==='llm');
    assert(index>=0);
    await evaluate('document.querySelectorAll("#audit-rows button")['+index+'].click()');
    await until(el('rule-details')+'.textContent.includes("weight")');
    assert.equal(await content('rationale'),stats.generations[1].standings[index].rationale);
    assert((await content('ancestry')).includes(stats.generations[1].standings[index].parent_ids[0]));
    await linked(1,stats.generations[1].standings[index].lineage_slot);
    assert(await evaluate('document.documentElement.scrollWidth<=1280 && document.documentElement.scrollHeight<=800'));
    await checkTypeScale('Desktop evolution');
    await snap('evolution.png');
    await metrics(390,844,2);
    assert(await evaluate('document.documentElement.scrollWidth<=390'));
    await checkTypeScale('Mobile evolution DPR2');
    await metrics(1280,800,1);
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
    await change('compare-target','0:0');
    await until(el('rule-details')+'.textContent.includes("跨策略明细对比需要配套策略文件")');
    assert(await evaluate(el('export-strategy')+'.disabled'));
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
    await change('compare-target','0:1');
    assert((await content('rule-details')).includes('跨策略明细对比需要配套策略文件'));
    assert(await evaluate(el('export-strategy')+'.disabled'));
    await click('export-report'); assert((await content('status')).includes('_report.md'));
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
