// Run against an installed Chromium browser. No driver, npm packages or external server.
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {readFile,writeFile,mkdir,mkdtemp,readdir,copyFile,rm,lstat} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {ruleDiff} from '../src/rule_diff.js';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';

const root=fileURLToPath(new URL('../../',import.meta.url));
const pages=process.argv.includes('--pages');
const sitePrefix='/arena-preview/';
const legionRules={map_width:64,map_height:64,initial_units_per_faction:20,max_units_per_faction:80,max_ticks:800};
const siteFiles=new Set(), siteFailures=[];
let siteDirectory;
async function assemblePages(directory) {
    await mkdir(directory); // Refuse a stale build or an existing non-empty publication directory.
    const names=['viewer/index.html','viewer/wasm/arena_sim.js','viewer/wasm/arena_sim.wasm',
        ...['styles','panels','evolution','studio','workshop'].map(n=>'viewer/'+n+'.css'),
        ...['strategy','match_config','batch_manifest','replay_frame','generation_stats','benchmark_report','map_elites'].map(n=>'contracts/'+n+'.schema.json'),
        ...['miner_coop','raider_aggro','nomad_scout','v2/sentinel_fsm','champions/t13_swiss','champions/t13_llm',
            'sample_match_config','sample_batch_manifest','sample_generation_stats','sample_benchmark_report','sample_map_elites'].map(n=>'contracts/examples/'+n+'.json'),
        'contracts/examples/sample_replay.jsonl'];
    // Follow only runtime module imports from the browser entry point and its worker.
    const modules=['viewer/src/app.js','viewer/src/wasm_worker.js'];
    for(let i=0;i<modules.length;i++) {
        const name=modules[i], text=await readFile(path.join(root,name),'utf8');
        for(const match of text.matchAll(/(?:from\s*|import\s*)['"](\.\.?\/[^'"]+\.js)['"]/g)) {
            const dependency=path.posix.normalize(path.posix.join(path.posix.dirname(name),match[1]));
            if(dependency==='viewer/wasm/arena_sim.js') continue;
            assert.match(dependency,/^viewer\/src\/[\w-]+\.js$/);
            if(!modules.includes(dependency)) modules.push(dependency);
        }
    }
    for(const name of [...names,...modules]) {
        const source=path.join(root,name), target=path.join(directory,name);
        assert((await lstat(source)).isFile(),name);
        await mkdir(path.dirname(target),{recursive:true});
        if(name.endsWith('.wasm')) await copyFile(source,target);
        else {
            let data=await readFile(source,'utf8');
            assert(!/(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|github_pat_[A-Za-z0-9_]{25,}|sk-[A-Za-z0-9_-]{24,}|AKIA[A-Z0-9]{16})/.test(data),name+' contains credentials');
            if(name==='viewer/index.html') {
                assert(!data.includes('name="arena-studio"'));
                data=data.replace('</head>','<meta name="arena-static" content="1">\n</head>');
                for(const m of data.matchAll(/(?:src|href)="\.\/([^"]+)"/g))
                    assert([...names,...modules].includes('viewer/'+m[1]),'missing '+m[1]);
            }
            await writeFile(target,data);
        }
        siteFiles.add(name);
    }
    await writeFile(path.join(directory,'index.html'),'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="icon" href="data:,"><meta http-equiv="refresh" content="0;url=./viewer/"><title>AI 策略进化竞技场</title><a href="./viewer/">进入竞技场</a></html>');
    siteFiles.add('index.html');
    console.log('Pages package: '+siteFiles.size+' allowlisted files');
}
async function servePages(pathname,res) {
    let name=pathname.startsWith(sitePrefix)?pathname.slice(sitePrefix.length):null;
    if(name!==null && (!name || name.endsWith('/'))) name+='index.html';
    if(!siteFiles.has(name)) {siteFailures.push(pathname);res.writeHead(404).end();return;}
    const types={'.html':'text/html','.js':'text/javascript','.wasm':'application/wasm','.json':'application/json','.css':'text/css'};
    res.writeHead(200,{'Content-Type':types[path.extname(name)]||'text/plain'}).end(await readFile(path.join(siteDirectory,name)));
}

const evidence=path.join(root,'viewer/build');
const realPath='engine/build/reproducibility/replay-1.jsonl';
const examplePath='contracts/examples/sample_replay.jsonl';
const real=pages?[]:(await readFile(path.join(root,realPath),'utf8')).trim().split('\n').map(JSON.parse);
const frames=real.slice(1,-1), last=frames.length-1, header=real[0];
const browser=process.env.VIEWER_BROWSER || [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium','/usr/bin/google-chrome'
].find(existsSync);
assert(browser,'Set VIEWER_BROWSER to a Chromium executable');
const python=process.env.VIEWER_PYTHON || path.join(root,process.platform==='win32'?'.venv/Scripts/python.exe':'.venv/bin/python');
const screenshotNames=[];
const sampleStats='contracts/examples/sample_generation_stats.json';
const staticApiRequests=[];
let missingUsage=false, usageRequests=0;
let missing=false, missingStrategy=null, missingBenchmark=false, corruptBenchmark=false, benchmarkRequests=0;
const server=createServer(async(req,res)=>{
    const pathname=new URL(req.url,'http://localhost').pathname;
    if (pathname.startsWith('/api/')) staticApiRequests.push(pathname);
    if(pages) return servePages(pathname,res);
    // Mirror the directory listings of the documented python -m http.server workflow.
    const directory = pathname.startsWith('/fixture/') ? path.join(run,pathname.slice(9)) : path.join(root,pathname.slice(1));
    if (pathname.endsWith('/') && pathname!=='/viewer/' &&
        (['/','/contracts/examples/','/engine/','/engine/build/','/engine/build/reproducibility/'].includes(pathname) ||
         /^\/fixture\/(?:qd\/|ab\/(?:[\w-]+\/)?)?(?:replays\/|gen_\d+\/(?:strategies\/)?)?$/.test(pathname))) {
        const entries=await readdir(directory,{withFileTypes:true});
        const names=entries.filter(f=>pathname+f.name!==missingStrategy &&
            !(missingUsage && f.name==='llm_usage.json') &&
            !(missingBenchmark && pathname+f.name==='/fixture/benchmark.json') && !(missing && pathname+f.name==='/'+realPath))
            .map(f=>encodeURIComponent(f.name)+(f.isDirectory()?'/':''));
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end('<title>Directory listing for '+pathname+
            '</title>'+names.map(n=>'<a href="'+n+'">'+n+'</a>').join(''));
        return;
    }
    const name=pathname==='/viewer/' ? 'viewer/index.html' : pathname.slice(1);
    const permitted=/^viewer\/(?:index\.html|[\w-]+\.css|src\/[\w-]+\.js)$/.test(name)
        || /^viewer\/wasm\/arena_sim\.(js|wasm)$/.test(name)
        || /^contracts\/examples\/(miner_coop|nomad_scout|raider_aggro|v2\/sentinel_fsm|champions\/t13_(?:swiss|llm))\.json$/.test(name)
        || ['contracts/strategy.schema.json','contracts/match_config.schema.json','contracts/map_elites.schema.json',realPath,examplePath,sampleStats,'contracts/replay_frame.schema.json','contracts/generation_stats.schema.json','contracts/benchmark_report.schema.json'].includes(name)
        || /^fixture\/(?:qd\/|ab\/(?:[\w-]+\/)?)?(?:(?:generation_stats|benchmark|map_elites|ab_report|llm_usage|lineage_memory)\.json|gen_\d+\/strategies\/slot_\d+\.json|replays\/gen_\d+\.jsonl)$/.test(name);
    if (name==='fixture/llm_usage.json') {
        usageRequests++;
        if (missingUsage) {res.writeHead(404).end();return;}
    }
    if (name==='fixture/benchmark.json') {
        benchmarkRequests++;
        if (missingBenchmark) {res.writeHead(404).end();return;}
        if (corruptBenchmark) {res.writeHead(200,{'Content-Type':'application/json'}).end('{}');return;}
    }
    if (!permitted || pathname===missingStrategy || (missing && name===realPath)) {res.writeHead(404).end();return;}
    try {
        const data=await readFile(name.startsWith('fixture/') ? path.join(run,name.slice(8)) : path.join(root,name));
        const types={'.wasm':'application/wasm','.js':'text/javascript','.html':'text/html','.css':'text/css','.json':'application/json'};
        res.writeHead(200,{'Link':'<./>; rel="index"','Content-Type':name.endsWith('.wasm') ? 'application/wasm' : (types[path.extname(name)]||'text/plain')+'; charset=utf-8','Cache-Control':'no-store'}).end(data);
    } catch {res.writeHead(404).end();}
});
let proc;
const errors=[], pending=new Map();
const studioResponses=[], evolutionRequests=[];
let studioProcess, studioOrigin;
let session, serial=0, buffer=Buffer.alloc(0);
function receiveBrowserData(chunk) {
    buffer=Buffer.concat([buffer,chunk]);
    let end;
    while ((end=buffer.indexOf(0))>=0) {
        const m=JSON.parse(buffer.subarray(0,end).toString());
        buffer=buffer.subarray(end+1);
        if (m.id && pending.has(m.id)) {pending.get(m.id)(m);pending.delete(m.id);}
        if (pages && m.method==='Network.requestWillBeSent' && new URL(m.params.request.url).pathname.startsWith('/api/'))
            staticApiRequests.push(m.params.request.url);
        if (pages && m.method==='Network.responseReceived' && m.params.response.status>=400)
            siteFailures.push(m.params.response.url);
        if (m.method==='Network.requestWillBeSent' && studioOrigin) {
            const req=m.params.request;
            if (req.method==='POST' && req.url===studioOrigin+'/api/evolutions')
                evolutionRequests.push(JSON.parse(req.postData));
        }
        if (m.method==='Network.responseReceived' && studioOrigin) {
            const {url,status}=m.params.response;
            if (url.startsWith(studioOrigin+'/')) studioResponses.push({path:new URL(url).pathname,status});
        }
        if (m.method==='Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text);
        if (m.method==='Runtime.consoleAPICalled' && m.params.type==='error') errors.push(JSON.stringify(m.params.args));
        if (m.method==='Log.entryAdded' && m.params.entry.level==='error') errors.push({url:m.params.entry.url,message:m.params.entry.text});
    }
}
function send(method,params={},sessionId=session,timeoutMs=12000) {
    const id=++serial;
    return new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout '+method));},timeoutMs);
        pending.set(id,m=>{clearTimeout(timeout);m.error?reject(Error(m.error.message)):resolve(m.result);});
        proc.stdio[3].write(JSON.stringify({id,method,params,sessionId:sessionId??undefined})+'\0');
    });
}
async function evaluate(expression) {
    const {result,exceptionDetails}=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description||exceptionDetails.text);
    return result.value;
}
async function until(expression,timeoutMs=5000) {
    const deadline=Date.now()+timeoutMs;
    while (Date.now()<deadline) {if(await evaluate(expression))return;await sleep(30);}
    const status=await evaluate("document.querySelector('#status')?.textContent");
    const monitor=await evaluate("document.querySelector('#studio-job-monitor')?.innerText");
    const workshop=await evaluate("document.querySelector('#work-message')?.textContent");
    throw Error('UI timeout: '+expression+' / '+status+' / '+workshop+' / '+(monitor??'')+' / '+JSON.stringify(errors));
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
    const height=['evolution.png','studio.png'].includes(name) ? await evaluate('document.documentElement.scrollHeight') : 800;
    const {data}=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,
        clip:{x:0,y:0,width:1280,height,scale:1}});
    await writeFile(path.join(run,name),Buffer.from(data,'base64'));
    screenshotNames.push(name);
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
const change = (id,value)=>evaluate(el(id)+'.value='+JSON.stringify(value)+';'+el(id)+'.dispatchEvent(new Event("change"))');
async function changeLayer(layer) {
    const canvas=el('map');
    return evaluate('(()=>{const before='+canvas+'.toDataURL();const b=document.querySelector(\'[data-layer="'+layer+'"]\');b.click();const after='+canvas+'.toDataURL();b.click();return before!==after})()');
}
const selector=value=>'document.querySelector('+JSON.stringify(value)+')';

async function checkStudioLayout(label) {
    for (const [width,height] of [[1280,800],[390,844]]) {
        await metrics(width,height,2);
        assert.equal(await evaluate('devicePixelRatio'),2);
        assert(await evaluate('document.documentElement.scrollWidth<='+width),label+' horizontal overflow at '+width);
        await checkTypeScale(label+' '+width+' DPR2');
    }
    await metrics(1280,800,1);
}


async function checkFullLoad(url) {
    const fixture = JSON.parse(await readFile(path.join(evidence,'benchmark/full-load.json'),'utf8'));
    await send('Page.navigate',{url});
    await until(el('status')+'?.textContent.includes("帧")');
    await metrics(1280,800,1);
    async function measure(match, startTick) {
        const {playMatch} = await import('./src/wasm_client.js');
        const {parseReplay} = await import('./src/parser.js');
        const {ArenaRenderer} = await import('./src/renderer.js');
        const schema = await (await fetch('../contracts/replay_frame.schema.json')).json();
        const start = performance.now();
        const {replay:text} = await playMatch(match);
        const received = performance.now();
        const replay = parseReplay(text,schema);
        const indexed = performance.now();
        const full = replay.stats.slice(startTick,startTick+300);
        if (full.length!==300 || full.some(rows=>rows.length!==6 || rows.some(r=>r.alive!==100))) {
            throw Error('WASM replay does not sustain 600 units for 300 ticks');
        }
        const map = document.getElementById('map');
        const renderer = new ArenaRenderer(map);
        const timers = [], submits = [];
        for (let tick=startTick; tick<startTick+60; tick++) {
            await new Promise(requestAnimationFrame);
            const before = performance.now();
            renderer.draw(replay,tick,null);
            const submitted = performance.now();
            // Include pending Canvas raster work. Exclude rAF scheduling and replay parsing.
            renderer.ctx.getImageData(0,0,1,1);
            timers.push(performance.now()-before);
            submits.push(submitted-before);
        }
        const p95 = values=>values.toSorted((a,b)=>a-b)[Math.ceil(.95*values.length)-1];
        const data = new TextEncoder().encode(text);
        const digest = await crypto.subtle.digest('SHA-256',data);
        return {workerMs:received-start,parseIndexMs:indexed-received,frameCount:timers.length,
            canvas:[map.width,map.height],dpr:devicePixelRatio,firstFullTick:startTick,
            meanMs:timers.reduce((a,b)=>a+b,0)/timers.length,p95Ms:p95(timers),
            submitP95Ms:p95(submits),replayBytes:data.length,
            sha256:Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('')};
    }
    const expression = '('+measure.toString()+')('+JSON.stringify(fixture.match)+','+fixture.startTick+')';
    const {result,exceptionDetails} = await send('Runtime.evaluate',
        {expression,returnByValue:true,awaitPromise:true},session,120000);
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description||exceptionDetails.text);
    const measured = result.value;
    assert.equal(measured.sha256,fixture.sha256);
    assert(measured.canvas.every(n=>n>1));
    console.log('600-unit browser benchmark '+JSON.stringify(measured));
}

async function checkStaticStudio(url) {
    await send('Page.navigate',{url});
    await until(el('status')+'?.textContent.includes("帧")');
    assert.equal(await evaluate(el('studio-mode')+'.getAttribute("aria-pressed")'),'false');
    assert(!await evaluate('document.querySelector(' + JSON.stringify('meta[name="arena-studio"]') + ')'));
    await click('studio-mode');
    await until(el('studio-offline')+'?.getClientRects().length');
    const command=String.raw`.\.venv\Scripts\python.exe -m evolver.studio --port 8765`;
    assert((await content('studio-offline')).includes(command));
    assert((await content('studio-offline')).includes('http://127.0.0.1:8765/viewer/'));
    // Capture the write at the Clipboard API boundary without changing the user's OS clipboard.
    await evaluate('Object.defineProperty(navigator.clipboard,"writeText",{value:async text=>{window.copiedCommand=text;}})');
    await click('copy-studio-command');
    assert.equal(await evaluate('window.copiedCommand'),command);
    await checkStudioLayout('Offline Studio');
    assert.deepEqual(staticApiRequests,[]);
    assert.deepEqual(errors,[]);
}

async function startLiveStudio(runsDir) {
    // The test uses an empty env file and offline mutation, even on a configured developer machine.
    const envFile=path.join(run,'empty.env');
    await writeFile(envFile,'');
    const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^LLM_/i.test(name)));
    studioProcess=spawn(python,['-B','-u','-m','evolver.studio','--port','0','--runs-dir',runsDir,'--env-file',envFile],{
        cwd:root,env:{...env,PYTHONIOENCODING:'utf-8',PYTHONDONTWRITEBYTECODE:'1'},
        stdio:['ignore','pipe','pipe'],windowsHide:true,detached:process.platform!=='win32'
    });
    let stdout='', stderr='';
    return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('Studio startup timed out: '+stderr)),20000);
        studioProcess.stderr.setEncoding('utf8').on('data',part=>{stderr=(stderr+part).slice(-1500);});
        studioProcess.stdout.setEncoding('utf8').on('data',part=>{
            stdout=(stdout+part).slice(-1500);
            const match=stdout.match(/http:\/\/127\.0\.0\.1:\d+\/viewer\//);
            if (match) {clearTimeout(timer);resolve(match[0]);}
        });
        studioProcess.once('error',error=>{clearTimeout(timer);reject(error);});
        studioProcess.once('exit',code=>{clearTimeout(timer);reject(Error('Studio exited '+code+': '+stderr));});
    });
}

async function waitForExit(child,ms) {
    if (child.exitCode!==null || child.signalCode!==null || !child.pid) return;
    await once(child,'exit',{signal:AbortSignal.timeout(ms)});
}

async function stopOwnedProcess(child) {
    if (child.exitCode!==null || child.signalCode!==null || !child.pid) return;
    if (process.platform==='win32') {
        // A Windows virtualenv launcher has a separate Python process under it.
        const killed=spawnSync('taskkill',['/pid',String(child.pid),'/T','/F'],{windowsHide:true,encoding:'utf8'});
        if (killed.error) throw killed.error;
    } else if (child===studioProcess) {
        process.kill(-child.pid,'SIGTERM');
    } else {
        child.kill('SIGTERM');
    }
    try {await waitForExit(child,3000);} catch (error) {
        if (error.name!=='AbortError') throw error;
        if (process.platform!=='win32' && child===studioProcess) process.kill(-child.pid,'SIGKILL');
        else child.kill('SIGKILL');
        await waitForExit(child,3000);
    }
}

async function publishScreenshots() {
    await mkdir(evidence,{recursive:true});
    for (const name of screenshotNames) {
        await copyFile(path.join(run,name),path.join(evidence,name));
    }
}

async function checkLiveStudio() {
    const runsDir=path.join(run,'studio-runs');
    const studioURL=await startLiveStudio(runsDir);
    studioOrigin=new URL(studioURL).origin;
    await send('Page.navigate',{url:studioURL+'?mode=studio'});
    await until(el('studio-mode')+'?.getAttribute("aria-pressed")==="true"');
    await until(el('studio-engine')+'?.innerText.includes("就绪")');
    const field=(form,name)=>selector('#studio-'+form+'-form [name="'+name+'"]');
    const setField=(form,name,value)=>evaluate('(()=>{const input='+field(form,name)+';input.value='+
        JSON.stringify(String(value))+';input.dispatchEvent(new Event("input",{bubbles:true}));'+
        'input.dispatchEvent(new Event("change",{bubbles:true}));})()');
    for (const form of ['match','evo']) {
        const selected=await evaluate('[...document.querySelectorAll('+JSON.stringify('#studio-'+form+'-form [name=strategies]:checked')+
            ')].map(input=>input.value.split("/").pop()).sort()');
        assert.deepEqual(selected,['miner_coop.json','nomad_scout.json','raider_aggro.json']);
    }
    assert(await evaluate(field('match','auto_watch')+'.checked'));
    assert.equal(await evaluate(field('match','max_ticks')+'.value'),'200');
    for (const [name,value] of [['crossover_rate',''],['generations','5'],['seeds_per_generation','3'],['bench_seeds','0'],['elite_count','1'],['max_ticks','150']]) {
        assert.equal(await evaluate(field('evo',name)+'.value'),value);
    }
    assert.equal(await evaluate(field('match','map_preset')+'.value'),'32x32');
    await checkStudioLayout('Online Studio');
    const seed='18446744073709551615';
    await setField('match','tactics','高频信号战');
    await setField('match','seed',seed);
    await setField('match','max_ticks',40);
    await click('run-match');
    await until(el('replay-mode')+'.getAttribute("aria-pressed")==="true" && '+el('seed')+'.textContent==='+
        JSON.stringify(seed)+' && Number('+el('tick')+'.textContent)>0',60000);
    assert.equal(await content('dimensions'),'32 × 32');
    assert.equal(await evaluate('document.querySelectorAll("#standings tbody tr").length'),3);
    const matchReplay=studioResponses.find(r=>r.path.startsWith('/studio-runs/studio_matches/') && r.path.endsWith('/replay.jsonl') && r.status===200);
    assert(matchReplay,'browser loaded the newly generated match replay');
    const matchDirectory=path.dirname(matchReplay.path.slice('/studio-runs/'.length));
    const matchConfig=JSON.parse(await readFile(path.join(runsDir,matchDirectory,'match_config.json'),'utf8'));
    assert.equal(matchConfig.rules_params.max_ticks,40);
    assert.equal(matchConfig.rules_params.signal_radius,20);
    const reproduced=await evaluate(`(async()=>{
        const {readArenaPackage}=await import('./src/share_gif.js');
        const {playMatch}=await import('./src/wasm_client.js');
        const replayURL=${JSON.stringify(matchReplay.path)};
        const packageURL=new URL('match.arena.json',new URL(replayURL,location.href));
        const match=readArenaPackage(await (await fetch(packageURL)).text());
        return (await playMatch(match)).replay===await (await fetch(replayURL)).text();
    })()`);
    assert(reproduced,'Studio package must reproduce the complete native replay');

    assert.equal(await evaluate(el('edit-replay')+'.hidden'),false);
    await click('edit-replay');await until(el('trial-seed')+'.value==='+JSON.stringify(seed));

    await click('studio-mode');
    assert(await evaluate(el('protocol-field')+'.hidden'));
    const runId='browser_random';
    await setField('evo','run_id',runId);
    await setField('evo','generations',2);
    await setField('evo','seeds_per_generation',1);
    await setField('evo','bench_seeds',4);
    await setField('evo','tactics','资源荒漠');
    await setField('evo','evolution_seed',2026);
    await setField('evo','max_ticks',25);
    await click('run-evolution');
    await until(selector('#studio-job-monitor[data-kind=evolution][data-status=succeeded]')+'!==null',90000);
    await until(el('studio-analyze')+'?.getClientRects().length && !'+el('studio-analyze')+'.disabled');
    await until(selector('#studio-history button')+'!==null');
    await checkStudioLayout('Completed Studio');
    await evaluate('window.scrollTo(0,0)');
    await snap('studio.png');
    await click('studio-analyze');
    await until(el('stats-mode')+'.getAttribute("aria-pressed")==="true" && '+el('overview')+'.textContent.includes("browser_random")');
    await until(el('overview')+'.textContent.includes("基准最佳")');
    await click('register-boss');await until(el('register-boss')+'.textContent==="已加入天梯守关池"');
    const statsPath='/studio-runs/'+runId+'/generation_stats.json';
    assert(studioResponses.some(r=>r.path===statsPath && r.status===200));
    const output=path.join(runsDir,runId);
    const result=JSON.parse(await readFile(path.join(output,'generation_stats.json'),'utf8'));
    assert.equal(result.mutator_mode,'random');
    assert.equal(result.summary.completed_generations,2);
    assert.equal(result.config.seeds_per_generation,1);
    assert.equal(result.config.rules_params.max_ticks,25);
    assert.equal(result.config.rules_params.resource_cluster_count,3);
    assert.equal(result.evolution_seed,2026);
    assert.equal(await evaluate(el('metric')+'.options.length'),6);
    assert.equal(await evaluate('document.querySelectorAll("#curve [role=button]").length'),6);
    assert.equal(await evaluate('document.querySelectorAll("#evo-matrix [data-matrix-gen]").length'),6);

    // Compare two real strategies and match the rendered rule-level details against their files.
    const [parents,children]=await Promise.all(result.generations.map(gen=>Promise.all(gen.standings.map(async row=>({
        slot:row.lineage_slot,strategy:JSON.parse(await readFile(path.join(output,row.strategy_path),'utf8'))
    })))));
    const pairs=children.flatMap(child=>parents.map(parent=>({parent,child,diff:ruleDiff(parent.strategy,child.strategy)})));
    const pair=pairs.sort((a,b)=>b.diff.modified.length-a.diff.modified.length)
        .find(({diff})=>diff.modified.length+diff.added.length+diff.removed.length>0);
    assert(pair,'real run contains distinct rules to compare');
    await evaluate(selector('[data-matrix-gen="1"][data-matrix-slot="'+pair.child.slot+'"]')+'.click()');
    await evaluate(el('compare-target')+'.value="0:'+pair.parent.slot+'";'+el('compare-target')+'.dispatchEvent(new Event("change"))');
    await until(el('diff-summary')+'.textContent.includes("修改 /")');
    const articles=await evaluate('[...document.querySelectorAll("#rule-details article")].map(article=>article.innerText)');
    const changes=[...pair.diff.modified,...pair.diff.added,...pair.diff.removed];
    assert.equal(articles.length,changes.length);
    for (const rule of changes) assert(articles.some(article=>article.includes(rule.id)),rule.id);
    for (const rule of pair.diff.modified) {
        for (const change of rule.changes) assert(articles.some(article=>article.includes(change.field)),change.field);
    }
    await click('studio-mode');
    const analysisAction='[...document.querySelectorAll("#studio-history button")].find(button=>button.textContent.includes("分析"))';
    await until(analysisAction+'!==undefined');
    await evaluate(analysisAction+'.click()');
    await until(el('stats-mode')+'.getAttribute("aria-pressed")==="true" && '+el('overview')+'.textContent.includes("browser_random")');
    assert.equal('crossover_rate' in evolutionRequests.find(r=>r.run_id===runId),false);
    await click('studio-mode');
    const zeroRun='browser_zero_crossover';
    await setField('evo','run_id',zeroRun);
    await setField('evo','tactics','大军团混战');
    await setField('evo','max_ticks',25);
    await setField('evo','generations',1);
    await setField('evo','bench_seeds',0);
    await setField('evo','crossover_rate',0);
    await evaluate(field('evo','map_elites')+'.checked=true');
    await click('run-evolution');
    await until(el('studio-job-monitor')+'.textContent.includes('+JSON.stringify(zeroRun)+') && '+
        selector('#studio-job-monitor[data-status=succeeded]')+'!==null',60000);
    const explicit=evolutionRequests.find(r=>r.run_id===zeroRun);
    assert.equal(explicit.map_elites,true);
    assert.equal(explicit.crossover_rate,0);
    assert.deepEqual(explicit.rules_params,{...legionRules,max_ticks:25});
    const legionStats=JSON.parse(await readFile(path.join(runsDir,zeroRun,'generation_stats.json'),'utf8'));
    assert.equal(legionStats.summary.completed_generations,1);
    assert.deepEqual(legionStats.config.rules_params,explicit.rules_params);
    await click('studio-analyze');await until('document.querySelector("#qd-grid button:enabled")!==null');
    await evaluate('document.querySelector("#qd-grid button:enabled").click()');
    await evaluate('document.querySelector("#qd-elite button").click()');
    await until('document.querySelector("#qd-elite button")?.textContent==="已加入天梯守关池"');
    await click('workshop-mode');await click('ladder-tab');
    await until(el('ladder-bosses')+'.childElementCount>=1');
    assert.equal(await content('ladder-source'),'本地工作台持久库');
    await evaluate('localStorage.setItem("arena.ladder.v1",JSON.stringify([{name:"旧纪录",elo:150000,wins:6,games:15}]))');
    await click('merge-ladder');await until(el('ladder-board')+'.rows.length===1');
    await click('merge-ladder');await until(el('work-message')+'.textContent.includes("已合并")');
    await click('ladder-run');await until(el('ladder-board')+'.rows.length===2',45000);
    await send('Page.navigate',{url:studioURL+'?mode=workshop'});await until(el('work-message')+'?.textContent.includes("校验通过")');
    await click('ladder-tab');await until(el('ladder-board')+'.rows.length===2');
    await click('studio-mode');
    await setField('match','tactics','大军团混战');
    await setField('match','max_ticks',40);
    await setField('match','seed','2026');
    await click('run-match');
    await until(el('replay-mode')+'.getAttribute("aria-pressed")==="true" && '+el('seed')+'.textContent==="2026" && Number('+el('tick')+'.textContent)>0',60000);
    assert.equal(await content('dimensions'),'64 × 64');
    const legionReplay=studioResponses.find(r=>r.path.startsWith('/studio-runs/studio_matches/') &&
        r.path.endsWith('/replay.jsonl') && r.path!==matchReplay.path && r.status===200);
    assert(legionReplay,'browser loaded the large-army native replay');
    const nativeLines=(await readFile(path.join(runsDir,legionReplay.path.slice('/studio-runs/'.length)),'utf8')).trimEnd().split('\n');
    const nativeHeader=JSON.parse(nativeLines[0]), nativeSummary=JSON.parse(nativeLines.at(-1));
    assert.equal(nativeHeader.seed,2026);
    for(const [key,value] of Object.entries({...legionRules,max_ticks:40})) assert.equal(nativeHeader.rules_params[key],value,key);
    assert.equal(nativeSummary.record_type,'summary');
    assert.equal(nativeSummary.total_ticks,nativeLines.length-2);
    console.log('Large-army Studio match and evolution completed: 64x64, initial=20, cap=80');
    console.log('Studio match package, presets, strategy and MAP-Elites registration, idempotent legacy merge and saved placement passed');
    for (const [route,status] of [['/api/capabilities',200],['/api/jobs',200],['/api/matches',202],['/api/evolutions',202]]) {
        assert(studioResponses.some(r=>r.path===route && r.status===status),route);
    }
    assert.deepEqual(studioResponses.filter(r=>r.status>=400),[],'Studio HTTP errors');
    assert.deepEqual(errors,[],'Studio console and runtime');
    console.log('Real Studio: 3 baseline strategies, 32x32 match autoplay, two random generations, history, six metrics, matrix, rule Diff and DPR2 screenshot passed; static API requests=0, Studio HTTP errors=0, console errors=0, uncaught=0');
}

async function closeTestServices() {
    try {
        if (proc?.pid && proc.exitCode===null && proc.signalCode===null) {
            try {await send('Browser.close',{},null);await waitForExit(proc,3000);} catch {}
            await stopOwnedProcess(proc);
        }
    } finally {
        if (server.listening) {
            server.closeAllConnections();
            await new Promise(resolve=>server.close(resolve));
        }
        if (studioProcess) await stopOwnedProcess(studioProcess);
    }
}

async function verifyPages(url) {
    await send('Page.navigate',{url});
    await until(el('status')+'?.textContent.includes("契约示例回放")',30000);
    await click('sample-stats');await until(el('stats-content')+' && !'+el('stats-content')+'.hidden');
    await click('workshop-mode');await until(el('work-message')+'?.textContent.includes("校验通过")');
    await evaluate("window.savedBlob=null; URL.createObjectURL=b=>{window.savedBlob=b;return 'blob:test'};HTMLAnchorElement.prototype.click=()=>{}");
    await evaluate("window.copiedURL=null;Object.defineProperty(navigator.clipboard,'writeText',{configurable:true,value:async url=>{window.copiedURL=url}})");
    await change('trial-width','999');
    for(const button of ['trial-package','trial-share']) {
        await evaluate(el('work-message')+'.textContent=""');
        await click(button);await until(el('work-message')+'.textContent.includes("map_width")');
        assert.equal(await evaluate('window.savedBlob===null && window.copiedURL===null && '+el('trial-share-url')+'.hidden'),true);
    }
    const presets={
        '标准均衡':{}, '资源荒漠':{resource_cluster_count:3,upkeep_cost:2,move_cost:4,regen_interval:3},
        '高频信号战':{signal_radius:20,signal_ttl:8,broadcast_cost:0}, '大军团混战':legionRules
    };
    let exported;
    for(const [i,[name,rules]] of Object.entries(presets).entries()) {
        await click('workshop-mode');
        await change('trial-preset',name);
        const seed=String(42+i);
        await change('trial-seed',seed);
        await evaluate('window.savedBlob=null');await click('trial-package');await until('!!window.savedBlob');
        exported=JSON.parse(await evaluate('savedBlob.text()'));
        assert.deepEqual(exported.rules_params,{map_width:32,map_height:32,...rules},name);
        if(name==='大军团混战') {
            await click('trial-share');await until('!!window.copiedURL');
            const sharedRules=await evaluate("(async()=>{const {decodeMatch}=await import('./src/share_gif.js');return (await decodeMatch(new URL(copiedURL).hash.slice(7))).rules_params})()");
            assert.deepEqual(sharedRules,exported.rules_params);
        }
        await click('trial');
        await until(el('replay-mode')+'.getAttribute("aria-pressed")==="true" && '+el('status')+'.textContent.includes("工坊试战") && '+el('seed')+'.textContent==='+JSON.stringify(seed),30000);
        assert.equal(await content('dimensions'),exported.rules_params.map_width+' × '+exported.rules_params.map_height);
        console.log(name+' seed='+seed+' WASM frames='+await evaluate('Number('+el('timeline')+'.max)+1'));
    }
    await click('exports');await evaluate('window.savedBlob=null');await click('export-package');await until('!!window.savedBlob');
    const json=await evaluate('savedBlob.text()'), file=path.join(run,'roundtrip.arena.json');
    assert.deepEqual(JSON.parse(json),exported);
    await writeFile(file,json);await click('close-export');await fileInput(file);
    await until(el('status')+'.textContent.includes("roundtrip.arena.json") && Number('+el('tick')+'.textContent)>0',30000);
    await click('edit-replay');await until(el('trial-preset')+'.value==="大军团混战"');
    assert.equal(await evaluate(el('trial-seed')+'.value'),JSON.parse(json).seed);
    await evaluate('window.dispatchEvent(new DragEvent("drop",{dataTransfer:(()=>{const dt=new DataTransfer();dt.items.add(new File(['+JSON.stringify(json)+'],"dropped.arena.json"));return dt;})()}))');
    await until(el('status')+'.textContent.includes("dropped.arena.json")',20000);
    await metrics(1280,800,1);assert(await evaluate('document.documentElement.scrollHeight<=800'));
    await metrics(390,844,2);assert(await evaluate('document.documentElement.scrollWidth<=390'));
    await checkTypeScale('Pages mobile replay');
    await click('exports');await evaluate(el('gif-start')+'.value=0;'+el('gif-end')+'.value=1');
    await click('gif-export');assert.equal(await evaluate('savedBlob.slice(0,6).text()'),'GIF89a');
    await click('close-export');await click('edit-replay');await click('ladder-tab');await click('ladder-run');
    await until(el('ladder-board')+'.rows.length===1',45000);
    assert.equal(await content('ladder-source'),'此浏览器本地存储');
    await evaluate(`(async()=>{
        const raw=JSON.stringify({v:2,spec:'9.0.0'});
        const zipped=await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
        window.matchCalls=0;
        const post=Worker.prototype.postMessage;
        Worker.prototype.postMessage=function(task,...args){if(task.operation==='match') ++window.matchCalls;return post.call(this,task,...args);};
        location.hash='match='+btoa(String.fromCharCode(...new Uint8Array(zipped))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
    })()`);
    await until(el('status')+'.textContent.includes("已停止自动重算")');
    assert((await content('status')).includes('9.0.0'));
    assert.equal(await evaluate('window.matchCalls'),0);
    assert.deepEqual(siteFailures,[]);assert.deepEqual(staticApiRequests,[]);assert.deepEqual(errors,[]);
    console.log('Pages root redirect, sample replay and stats, four presets, WASM trial, arena package file/drop, edit, ladder and GIF passed; HTTP failures=0, API requests=0, console errors=0');
}

const tempRoot=path.resolve(tmpdir());
const run=await mkdtemp(path.join(tempRoot,'arena-browser-'));
function generateFixture() {
    const fixture=spawnSync(python,['-B','-c',[
        'import sys, os, threading',
        'from pathlib import Path',
        'from evolver.ab_eval import main as compare',
        'from evolver.mock_server import server',
        'from evolver.cli import main',
        'with server() as mock:',
        '    thread = threading.Thread(target=mock.serve_forever, daemon=True)',
        '    thread.start()',
        '    try:',
        '        code = main(["--mutator","hybrid","--llm-base-url",f"http://127.0.0.1:{mock.server_port}/v1","--llm-model","browser-mock","--out-dir",sys.argv[1],"--generations","3","--seeds-per-gen","2","--bench-seeds","4","--rules-param","max_ticks=25","--run-id","viewer_mock"])',
        '        if not code:',
        '            os.environ["LLM_BASE_URL"] = f"http://127.0.0.1:{mock.server_port}/v1"',
        '            code = compare(["--models","browser-mock","--protocols","patch","--include-random","--generations","2","--seeds-per-gen","1","--bench-seeds","1","--rules-param","max_ticks=10","--out-dir",str(Path(sys.argv[1])/"ab")])',
        '        if not code:',
        '            code = main(["--population-size","32","--schedule-mode","swiss","--strategy-version","2.0.0","--map-elites","--crossover-rate","0.35","--out-dir",str(Path(sys.argv[1])/"qd"),"--generations","2","--seeds-per-gen","1","--rules-param","max_ticks=15","--run-id","viewer_qd"])',
        '    finally:',
        '        mock.shutdown()',
        '    sys.exit(code)'
    ].join('\n'),run],{cwd:root,encoding:'utf8',env:{...process.env,LLM_API_KEY:'',LLM_PROTOCOL:'patch',LLM_INPUT_COST_PER_1M:'0',LLM_OUTPUT_COST_PER_1M:'0',LLM_MAX_TOTAL_TOKENS:'100000',PYTHONIOENCODING:'utf-8'}});
    assert.equal(fixture.status,0,fixture.stderr);
}

async function verifyWorkspace(url,version,stats) {
    if (process.argv.includes('--long')) await checkFullLoad(url);
    await checkStaticStudio(url);
    await send('Page.navigate',{url:url+'?stats=../fixture/qd/generation_stats.json'});
    await until(el('qd-grid')+'?.children.length===64');
    await change('metric','elo');
    await evaluate("document.querySelector('#qd-grid button:enabled').click()");
    assert((await content('qd-elite')).includes('Elo'));
    assert.equal(await evaluate("document.querySelectorAll('#evo-matrix tbody tr').length"),32);
    await metrics(390,844,2);assert(await evaluate('document.documentElement.scrollWidth<=390'));
    await metrics(1280,800,1);console.log('32-slot MAP-Elites grid, elite selection, Elo and mobile matrix passed');
    await send('Page.navigate',{url:url+'?mode=workshop'});
    await until(el('work-message')+'?.textContent.includes("校验通过")');
    await change('template','3');
    await evaluate("const weight=document.querySelector('#rule-cards input[type=number]'); weight.value=51; weight.dispatchEvent(new Event('change'))");
    await evaluate(`(()=>{
        const field=document.getElementById('gene-json'), gene=JSON.parse(field.value);
        gene.rules.unshift(...['GUARD','FOLLOW'].map((type,i)=>({
            id:'cycle_'+i,priority:100,weight:1,conditions:[{metric:'SELF_STATE',op:'EQ',value:i}],
            action:i?{type,follow_target:'NEAREST_ALLY'}:{type,guard_target:'CURRENT_CELL'},set_state:1-i,set_reg:7
        })));
        field.value=JSON.stringify(gene);field.dispatchEvent(new Event('input'));
    })()`);
    await until("document.querySelector('#rule-cards summary')?.textContent.includes('cycle_0')");
    await evaluate(el('trial-seed')+'.value="9007199254740993"');
    await click('trial');
    await until(el('status')+'.textContent.includes("工坊试战")',15000);
    assert.equal(await content('seed'),'9007199254740993');
    const intercept=()=>evaluate("Object.defineProperty(navigator.clipboard,'writeText',{configurable:true,value:async()=>{}});window.savedBlob=null;URL.createObjectURL=(b)=>{window.savedBlob=b;return 'blob:test'};HTMLAnchorElement.prototype.click=()=>{}");
    const digest=()=>evaluate("savedBlob.arrayBuffer().then(b=>crypto.subtle.digest('SHA-256',b)).then(b=>Array.from(new Uint8Array(b),x=>x.toString(16).padStart(2,'0')).join(''))");
    await click('exports');await intercept();await click('jsonl-export');const trialHash=await digest();
    await click('share-match');await until(el('share-url')+'.value.includes("#match=")');
    const shared=await evaluate(el('share-url')+'.value');
    await evaluate(el('gif-start')+'.value=0;'+el('gif-end')+'.value=2');await click('gif-export');
    assert.equal(await evaluate('savedBlob.slice(0,6).text()'),'GIF89a');assert(await evaluate('savedBlob.size>800'));
    await send('Page.navigate',{url:shared});await until(el('status')+'?.textContent.includes("分享对局")',15000);
    await click('exports');await intercept();await click('jsonl-export');assert.equal(await digest(),trialHash);
    const marked=await evaluate(`(async()=>{
        const frames=(await savedBlob.text()).trim().split('\\n').map(JSON.parse).filter(r=>r.record_type==='frame');
        return ['GUARD','FOLLOW'].map(action=>{
            for(const frame of frames) {
                const unit=frame.units.find(u=>u.action===action && (u.state || u.reg));
                if(unit) return {tick:frame.tick,...unit};
            }
        });
    })()`);
    await click('close-export');
    for(const [i,unit] of marked.entries()) {
        assert(unit,'Missing 2.0 action in seeded trial');
        await seek(unit.tick);await clickPoint(await cellPoint(unit.x,unit.y,32,32));
        const detail=await content('inspector');
        assert(detail.includes(i?'跟随':'守卫') && detail.includes((unit.state??0)+' / '+(unit.reg??0)));
    }
    await click('workshop-mode');await until(el('work-message')+'?.textContent.includes("校验通过")');
    await click('ladder-tab');
    const originalPool=await content('ladder-pool');
    const challenger=await evaluate(el('gene-json')+'.value');
    const fractional=challenger.replace(/"generation":\s*\d+/, '"generation":1.00000000000000001');
    assert.notEqual(fractional,challenger);
    await evaluate('(()=>{const dt=new DataTransfer();dt.items.add(new File(['+JSON.stringify(fractional)+
        '],"invalid.json"));const input=document.getElementById("ladder-files");input.files=dt.files;input.dispatchEvent(new Event("change"));})()');
    await until(el('work-message')+'.textContent.includes("fractional")');
    assert.equal(await content('ladder-pool'),originalPool);
    await evaluate(el('gene-json')+'.value='+JSON.stringify(fractional));
    await click('ladder-run');await until('!'+el('ladder-run')+'.disabled');
    assert((await content('work-message')).includes('fractional'));
    assert.equal(await evaluate(el('ladder-results')+'.rows.length'),0);
    await evaluate(el('gene-json')+'.value='+JSON.stringify(challenger));
    await click('ladder-run');await until(el('ladder-board')+'.rows.length===1',30000);
    assert.equal(await evaluate(el('ladder-results')+'.rows.length'),5);
    assert((await content('ladder-board')).includes('/15'));
    await metrics(390,844,2);assert(await evaluate('document.documentElement.scrollWidth<=390'));await click('editor-tab');
    assert(await evaluate('document.documentElement.scrollWidth<=390'));await checkTypeScale('策略工坊');
    await metrics(1280,800,1);console.log('Workshop, 15 ladder matches, GIF89a and shared replay SHA256 '+trialHash);
    assert.deepEqual(errors,[]);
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
    const download = async (id,name,directory=run) => {
        await click(id);
        assert((await content('status')).includes(name));
        for (let i=0;i<100;i++) {
            try {return await readFile(path.join(directory,name),'utf8');}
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
    await until(el('overview')+'.textContent.includes("基准最佳")');
    await until('!'+el('llm-dashboard')+'.hidden && !'+el('lineage-memory')+'.hidden');
    assert((await content('usage-metrics')).includes('补丁协议') && (await content('usage-metrics')).includes('达标'));
    assert((await content('hybrid-slots')).includes('随机槽位'));
    assert((await content('lineage-memory')).includes('Gen') || (await content('lineage-memory')).includes('规则变化'));
    const receipt=JSON.parse(await readFile(path.join(run,'llm_usage.json'),'utf8'));
    await evaluate(el('output-price')+'.value="2";'+el('output-price')+'.dispatchEvent(new Event("input"))');
    assert.equal(await content('local-cost'),'本地估算 USD '+(2*receipt.completion_tokens/1e6).toFixed(6));
    assert(await evaluate('!!document.querySelector("#benchmark-curve polygon")'));
    assert.equal(await evaluate(el('benchmark-rows')+'.children.length'),6);
    await change('benchmark-series','vs_baselines_duel');
    await evaluate('document.querySelector(\'#benchmark-curve [data-gen="1"]\').dispatchEvent(new MouseEvent("click"))');
    await linked(1,stats.generations[1].standings[0].lineage_slot);
    await change('benchmark-series','vs_hall_of_fame');
    assert(!await evaluate('document.querySelector(\'#benchmark-curve [data-gen="0"]\')'));
    await change('benchmark-series','primary_metrics');
    await pickMatrix(2,2); await linked(2,2);
    assert(await evaluate('!!document.querySelector(\'#benchmark-curve [data-gen="2"][aria-pressed=true]\')'));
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
    assert(md.includes('LLM 成本与健康统计'));
    assert(md.includes('固定基准评测与置信区间') && md.includes('Wilson 95% CI'));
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
    corruptBenchmark=true;
    await send('Page.navigate',{url:url+'?stats=../fixture/generation_stats.json'});
    await until(el('status')+'?.textContent.includes("固定基准未载入")');
    assert(await evaluate(el('benchmark-section')+'.hidden'));
    assert((await content('overview')).includes('browser-mock'));
    corruptBenchmark=false;
    missingBenchmark=true;
    const requestsBeforeMissing=benchmarkRequests, usageBeforeMissing=usageRequests;
    missingUsage=true;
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
    assert(await evaluate(el('benchmark-section')+'.hidden'));
    assert(!(await content('overview')).includes('基准最佳'));
    assert.equal(benchmarkRequests,requestsBeforeMissing,'missing benchmark must never issue a file request');
    assert(await evaluate(el('llm-dashboard')+'.hidden'));
    assert.equal(usageRequests,usageBeforeMissing);
    missingUsage=false;
    missingBenchmark=false;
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
    assert(await evaluate(el('benchmark-section')+'.hidden'));
    assert.equal(benchmarkRequests,requestsBeforeMissing);
    await change('generation','2');
    await change('compare-target','0:1');
    assert((await content('rule-details')).includes('跨策略明细对比需要配套策略文件'));
    assert(await evaluate(el('export-strategy')+'.disabled'));
    const localDownloads=path.join(run,'local-downloads');
    await mkdir(localDownloads);
    await send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:localDownloads},null);
    const localReport=await download('export-report',stats.run_id+'_report.md',localDownloads);
    assert(!localReport.includes('固定基准评测与置信区间'));
    await click('watch');
    assert((await content('status')).includes(stats.generations[2].representative_replay));
    assert(await evaluate(el('llm-dashboard')+'.hidden && '+el('lineage-memory')+'.hidden'));
    await send('Page.navigate',{url:url+'?ab=../fixture/ab/ab_report.json'});
    await until(el('ab-section')+' && !'+el('ab-section')+'.hidden && '+el('ab-section')+'.querySelectorAll("svg").length===2');
    assert((await content('ab-section')).includes('Wilson 95%'));
    await checkTypeScale('Desktop A/B');
    await metrics(390,844,2);
    assert(await evaluate('document.documentElement.scrollWidth<=390'));
    await checkTypeScale('Mobile A/B DPR2');
    await evaluate('document.querySelector("#ab-section button").click()');
    await until('!'+el('stats-content')+'.hidden && '+el('overview')+'.textContent.includes("model1-patch")');
    await evaluate(`(async()=>{const dt=new DataTransfer();dt.items.add(new File([await (await fetch('../fixture/ab/ab_report.json')).text()], 'comparison.json'));window.dispatchEvent(new DragEvent('drop',{dataTransfer:dt}))})()`);
    await until('!'+el('ab-section')+'.hidden && '+el('ab-section')+'.querySelector("button").disabled');
    assert((await content('ab-section')).includes('HTTP'));
    await metrics(1280,800,1);
    console.log('T09 dashboard, local pricing, lineage, missing sidecar requests=0, A/B CI and child navigation passed');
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
    assert.deepEqual(staticApiRequests,[],'static mode dispatched an API request');
    if (process.argv.includes('--long')) await checkLiveStudio();
    await publishScreenshots();
}

try {
    let stats;
    if(pages) {
        const index=process.argv.indexOf('--output-dir');
        siteDirectory=index===-1?path.join(run,'site'):path.resolve(process.argv[index+1]);
        await assemblePages(siteDirectory);
    } else {
        generateFixture();
        stats=JSON.parse(await readFile(path.join(run,'generation_stats.json'),'utf8'));
    }

    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const url='http://127.0.0.1:'+server.address().port+'/viewer/';
    proc=spawn(browser,['--headless','--disable-background-networking','--no-first-run','--no-default-browser-check',
        '--remote-debugging-pipe','--user-data-dir='+path.join(run,'test-profile'),'about:blank'],
        {stdio:['ignore','ignore','ignore','pipe','pipe'],windowsHide:true});
    await once(proc,'spawn');
    proc.stdio[4].on('data',receiveBrowserData);
    const version=await send('Browser.getVersion');
    const {targetId}=await send('Target.createTarget',{url:'about:blank'});
    ({sessionId:session}=await send('Target.attachToTarget',{targetId,flatten:true}));
    await Promise.all(['Page.enable','Runtime.enable','Log.enable','DOM.enable','Network.enable'].map(m=>send(m)));
    await metrics(1280,800,1);
    if(pages) await verifyPages(process.env.VIEWER_PAGES_URL || new URL(sitePrefix,url).href);
    else await verifyWorkspace(url,version,stats);
} finally {
    try {
        await closeTestServices();
    } finally {
        assert.equal(path.dirname(run),tempRoot);
        await rm(run,{recursive:true,maxRetries:10,retryDelay:150});
    }
}
