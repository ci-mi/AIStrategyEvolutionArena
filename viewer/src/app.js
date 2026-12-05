import {initWorkshop} from './editor_view.js';
import {playMatch} from './wasm_client.js';
import {encodeMatch,decodeMatch,encodeGif,download,arenaPackage,readArenaPackage} from './share_gif.js';
import {studioView} from './studio_view.js';
import {optionalArtifacts,hasDirectoryIndex} from './optional_artifacts.js';
import {parseStats,parseABReport} from './stats_parser.js';
import {evolutionView} from './evolution_view.js';
import {parseReplay} from './parser.js';
import {home, clamp, zoomAt, focusCell} from './camera.js';
import {ArenaRenderer} from './renderer.js';
import {renderAnnouncements} from './announcer.js';
import {adjacentTick, timelinePainter} from './timeline.js';
import {renderPanels} from './panels.js';

const $ = id => document.getElementById(id);
const canvas = $('map');
const renderer = new ArenaRenderer(canvas);
const layers = {signals:true, regen:true, events:true, ranges:true, announcements:true};
const examples = ['../engine/build/reproducibility/replay-1.jsonl', '../contracts/examples/sample_replay.jsonl'];
let replay=null, tick=0, selectedId=null, tab='live';
const drawTimeline = timelinePainter($('timeline-events'));
let filter = 'ALL', lockedFaction = null, previewFaction = null;
let hoverCell = null, highlightedEvent = null, regenTiles = new Set();

function paintPanels() {
    if (replay) renderPanels(replay,tick,selectedId,tab,filter,previewFaction ?? lockedFaction);
}

function updateHoverMeta() {
    const meta = $('hover-meta');
    if (!replay || !hoverCell) {meta.textContent = ''; return;}
    const {x, y} = hoverCell;
    const frame = replay.frames[tick];
    const amount = frame.resources.find(tile => tile[0] === x && tile[1] === y)?.[2] ?? 0;
    const unit = frame.units.find(u => u.x === x && u.y === y);
    const details = ['(' + x + ', ' + y + ')', '矿量 ' + amount];
    if (regenTiles.has(y * replay.header.rules_params.map_width + x)) details.push('再生矿脉');
    if (unit) details.push('#' + unit.id, replay.header.factions[unit.faction].strategy_name, '能量 ' + unit.energy);
    meta.textContent = details.join(' / ');
    meta.title = meta.textContent;
}

function eventTick(direction) {
    return replay ? adjacentTick(replay.eventIndex.ticksByType[filter], tick, direction) : null;
}
function jumpEvent(direction) {
    const target = eventTick(direction);
    if (target !== null) seek(target);
}

let playing=false, speed=1, lastTime=null, remainder=0, animation=0;
let loadVersion=0, controller=null, schemaPromise=null, indexedExamples=false;

function status(message, error=false) {
    $('status').textContent=message;
    $('status').title=message;
    $('status').classList.toggle('error',error);
}
let pulseFrame, pulseTarget, pulseStarted = 0, pulseRequest = 0;
function paint() {
    if (mode !== 'replay') return;
    const frame = replay?.frames[tick];
    const now = performance.now();
    if (pulseFrame !== frame || pulseTarget !== highlightedEvent) {
        pulseStarted = now;
        pulseFrame = frame;
        pulseTarget = highlightedEvent;
    }
    const hasPoint = highlightedEvent || (layers.events && frame?.events.length);
    const animate = hasPoint && !document.hidden && !renderer.motion?.matches;
    const pulsePhase = animate ? Math.min(1,(now - pulseStarted) / 240) : 1;
    renderer.draw(replay,tick,selectedId,layers,{
        hoverCell, highlightedEvent, highlightedFaction:previewFaction ?? lockedFaction, pulsePhase,
    });
    cancelAnimationFrame(pulseRequest);
    // Fast playback already paints new snapshots on its own animation clock.
    if (pulsePhase < 1 && (!playing || speed < 10)) pulseRequest = requestAnimationFrame(paint);
}
function refresh() {
    if (!replay) return;
    const frame=replay.frames[tick];
    const last=replay.frames.length-1;
    $('timeline').value=String(tick);
    $('timeline').style.setProperty('--progress', (last ? tick / last * 100 : 0) + '%');
    drawTimeline(replay.eventIndex, filter);
    $('prev-event').disabled = eventTick(-1) === null;
    $('next-event').disabled = eventTick(1) === null;
    $('timeline').disabled=last===0;
    $('tick').textContent=String(tick);
    $('tick-total').textContent=' / '+last;
    $('population').textContent='存活 '+frame.units.length;
    const count = filter === 'ALL' ? frame.events.length : frame.events.filter(e => e.type === filter).length;
    $('event-count').textContent = count + ' 条';
    $('first').disabled=$('back').disabled=tick===0;
    $('next').disabled=$('last').disabled=tick===last;
    $('play').disabled=last===0;
    paint();
    paintPanels();
    updateHoverMeta();
    renderAnnouncements(replay,tick,layers.announcements);
}
function setPlaying(on) {
    cancelAnimationFrame(animation);
    playing=on;
    lastTime=null;
    remainder=0;
    $('play').querySelector('span').textContent=on ? '暂停' : '播放';
    $('play').querySelector('use').setAttribute('href',on ? '#i-pause' : '#i-play');
    $('play').setAttribute('aria-label',on ? '暂停（空格）' : '播放（空格）');
    if (on) animation=requestAnimationFrame(advance);
}
function advance(now) {
    if (!playing) return;
    if (lastTime!==null) remainder+=(now-lastTime)*4*speed/1000;
    lastTime=now;
    const steps=Math.floor(remainder);
    if (steps>0) {
        remainder-=steps;
        highlightedEvent=null;
        tick=Math.min(tick+steps,replay.frames.length-1);
        refresh();
        if (tick===replay.frames.length-1) {setPlaying(false);return;}
    }
    animation=requestAnimationFrame(advance);
}
function togglePlay() {
    if (!replay || replay.frames.length<2) return;
    if (!playing && tick===replay.frames.length-1) {highlightedEvent=null;tick=0;refresh();}
    setPlaying(!playing);
}
function seek(to) {
    if (!replay) return;
    setPlaying(false);
    highlightedEvent=null;
    tick=Math.max(0,Math.min(replay.frames.length-1,to));
    refresh();
}
function selectUnit(id) {
    if (!replay) return;
    selectedId=id;
    selectTab('live');
    paint();
}
function selectTab(next) {
    tab=next;
    $('live-tab').setAttribute('aria-pressed',String(tab==='live'));
    $('insight-tab').setAttribute('aria-pressed',String(tab==='insights'));
    $('live-view').hidden=tab!=='live';
    $('insights').hidden=tab!=='insights';
    paintPanels();
}
async function fetchText(url,signal) {
    const response=await fetch(url,{signal});
    if (!response.ok) throw new Error('读取失败（HTTP '+response.status+'）');
    return response.text();
}
function schema() {
    if (!schemaPromise) schemaPromise=fetch('../contracts/replay_frame.schema.json')
        .then(response=>{
            if (!response.ok) throw Error('无法读取回放契约');
            indexedExamples=hasDirectoryIndex(response);
            return response.json();
        }).catch(error=>{schemaPromise=null;throw error;});
    return schemaPromise;
}
let mode='replay', replayLabel='等待加载回放', statsLabel='等待加载统计', statsContract=null;
const {showStats,showAB}=evolutionView({openStats:(url,read)=>loadURL(url,false,'stats',null,read),watch:(url,read)=>loadURL(url,true,'replay',null,read),status});

const studio = studioView(loadURL);
let replayText='', replayMatch=null;
const loadTrial=(match,text)=>load(async()=>({match,text,label:'工坊试战'}),'replay',true);
const workshop=initWorkshop(loadTrial);
function setMode(next) {
    mode=next;
    const isReplay=next==='replay', stats=next==='stats', isStudio=next==='studio';
    $('battlefield').hidden=!isReplay;
    $('evolution').hidden=!stats;
    $('studio').hidden=!isStudio;
    $('workshop').hidden=next!=='workshop';
    if(next==='workshop') workshop();
    $('stats-loaders').hidden=!stats;
    $('replay-loaders').hidden=!isReplay;
    document.querySelector('.sourcebar').hidden=isStudio || next==='workshop';
    document.querySelector('.seed').hidden=!isReplay;
    for (const name of ['replay', 'stats', 'studio', 'workshop'])
        $(name+'-mode').setAttribute('aria-pressed',String(name===mode));
    studio.setVisible(isStudio);
    if (!isReplay) setPlaying(false);
    else if (replay) refresh();
    status(stats ? statsLabel : replayLabel);
}
function navigate(next) {
    ++loadVersion;
    controller?.abort();
    setMode(next);
    if (next==='replay' && !replay) loadExample();
}
$('replay-mode').onclick=()=>navigate('replay');
$('stats-mode').onclick=()=>navigate('stats');

$('workshop-mode').onclick=()=>navigate('workshop');
$('studio-mode').onclick=()=>navigate('studio');

async function load(read, kind='replay', autoplay=false) {
    const version=++loadVersion;
    controller?.abort();
    controller=new AbortController();
    setPlaying(false);
    status(kind==='stats' ? '正在读取统计…' : '正在读取文件…');
    try {
        const {text,label,url,indexed,match}=await read(controller.signal);
        if (version!==loadVersion) return;
        if (kind==='detect') {
            const head=text.trimStart();
            let header;
            try { header=JSON.parse(head.split('\n',1)[0]); } catch { /* Pretty-printed JSON or damaged input. */ }
            kind=header?.record_type==='header' ? 'replay' :
                /"report_type"\s*:\s*"llm_ab_eval"/u.test(head) ? 'ab' :
                (/\.json$/i.test(label) || /"(generations|mutator_mode)"\s*:/u.test(head) ? 'stats' : 'replay');
        }
        if (kind==='ab') {
            const report=parseABReport(text);
            showAB(report,url??null,indexed);
            statsLabel=label+' ｜ '+report.arms.length+' 个实验臂';
            setMode('stats');
            return true;
        }
        if (kind==='stats') {
            statsContract ??= await fetchText('../contracts/generation_stats.schema.json').then(JSON.parse);
            if (version!==loadVersion) return;
            const parsed=parseStats(text,statsContract);
            const bundledSample=document.querySelector('meta[name="arena-static"]') && url===new URL('../contracts/examples/sample_generation_stats.json',location.href).href;
            showStats(parsed,bundledSample?null:(url??null),indexed);
            statsLabel=label+' ｜ '+parsed.generations.length+' 代';
            setMode('stats');
            return true;
        }
        const contract=await schema();
        if (version!==loadVersion) return;
        const parsed=parseReplay(text,contract);
        stopFocus();
        renderer.camera=home();
        updateZoomControls();
        replay=parsed;
        replayText=text; replayMatch=match??null;
        $('share-match').disabled=$('export-package').disabled=!replayMatch;
        $('edit-replay').hidden=!replayMatch;
        $('exports').disabled=false;
        canvas.parentElement.classList.toggle('has-reports',replay.eventIndex.ticksByType.ALL.length>0 || replay.eventIndex.milestones.size>0);
        tick=0;
        selectedId=null;
        lockedFaction=previewFaction=hoverCell=highlightedEvent=null;
        setFilter('ALL');
        regenTiles=new Set(replay.header.initial_regen_tiles.map(([x,y])=>y*replay.header.rules_params.map_width+x));
        $('empty').hidden=true;
        $('seed').textContent=replay.seedText;
        const p=replay.header.rules_params;
        $('dimensions').textContent=p.map_width+' × '+p.map_height;
        $('timeline').max=String(replay.frames.length-1);
        selectTab('live');
        replayLabel=label+' ｜ '+replay.frames.length+' 帧';
        setMode('replay');
        if (autoplay && replay.frames.length>1) setPlaying(true);
        return true;
    } catch (error) {
        if (version!==loadVersion) return;
        const reason=(kind==='stats'?'统计':'回放')+'加载失败：'+error.message+'。保留当前数据。';
        status(reason,true);
        if(mode==='workshop') $('work-message').textContent=reason;
        return false;
    }
}
function loadExample() {
    return load(async signal=>{
        try {
            await schema();
            if(document.querySelector('meta[name="arena-static"]') || (!indexedExamples && !studio.online))
                return {text:await fetchText(examples[1],signal),label:'契约示例回放'};
            const root=studio.online ? new URL('.',new URL(examples[0],location.href)) : new URL('../',location.href);
            const read=optionalArtifacts(root,indexedExamples);
            const response=await read(new URL(examples[0],location.href),signal);
            return {text:await response.text(),label:'引擎示例回放'};
        }
        catch(error) {
            if (signal.aborted) throw error;
            return {text:await fetchText(examples[1],signal),label:'引擎回放不可用，已载入契约示例'};
        }
    });
}
function loadFile(file) {
    if(file?.name.toLowerCase().endsWith('.arena.json')) return load(async signal=>{
        if(file.size>256*1024) throw Error('对战包超过 256 KiB');
        const match=readArenaPackage(await file.text());
        const result=await playMatch(match,signal);
        return {text:result.replay,match,label:file.name};
    },'replay',true);
    if (file) return load(async()=>({text:await file.text(),label:file.name}),'detect');
}

function loadURL(path, autoplay=false, kind='replay', sourceLabel=null, readArtifact=null, packageURL=null) {
    return load(async signal=>{
        const url=new URL(path,location.href);
        if (!['http:','https:'].includes(url.protocol)) throw Error('地址需要使用 HTTP 或 HTTPS');
        if(!studio.online && url.pathname.startsWith('/api/')) throw Error('静态页面无法载入工作台 API 地址');
        const response=readArtifact ? await readArtifact(url,signal) : await fetch(url,{signal});
        if (!response.ok) throw Error('读取失败（HTTP '+response.status+'）');
        const match=packageURL ? readArenaPackage(await fetchText(packageURL,signal)) : null;
        return {match,text:await response.text(),label:sourceLabel??url.pathname.split('/').pop(),url:response.url,indexed:hasDirectoryIndex(response)};
    },kind,autoplay);
}
$('sample-stats').onclick=()=>loadURL('../contracts/examples/sample_generation_stats.json',false,'stats','契约示例统计');
$('open-stats').onclick=()=>$('stats-file').click();
$('stats-file').onchange=()=>{const [file]=$('stats-file').files; $('stats-file').value='';loadFile(file);};
$('open-package').onchange=()=>{const [file]=$('open-package').files;$('open-package').value='';loadFile(file);};
$('edit-replay').onclick=()=>{const match=replayMatch;navigate('workshop');workshop(match);};
$('export-package').onclick=()=>{try {
    download(new Blob([arenaPackage(replayMatch)],{type:'application/json'}),'match.arena.json');
} catch(error) {$('export-note').textContent=error.message;}};
$('open').onclick=()=>$('file').click();
$('demo').onclick=loadExample;
$('file').onchange=()=>{const [file]=$('file').files; $('file').value='';loadFile(file);};
$('play').onclick=togglePlay;
$('first').onclick=()=>seek(0);
$('back').onclick=()=>seek(tick-1);
$('next').onclick=()=>seek(tick+1);
$('last').onclick=()=>seek(replay.frames.length-1);
$('timeline').oninput=event=>seek(Number(event.target.value));
$('live-tab').onclick=()=>selectTab('live');
$('insight-tab').onclick=()=>selectTab('insights');
$('prev-event').onclick=()=>jumpEvent(-1);
$('next-event').onclick=()=>jumpEvent(1);
let drag = null, suppressClick = false, focusRequest = 0;

function updateZoomControls() {
    const {scale} = renderer.camera;
    $('zoom-reset').textContent = Math.round(scale * 100) + '%';
    $('zoom-reset').disabled = $('zoom-out').disabled = scale <= 1;
    $('zoom-in').disabled = scale >= 6;
    canvas.classList.toggle('is-zoomed', scale > 1);
}
function stopFocus() { cancelAnimationFrame(focusRequest); }
function setZoom(scale, x, y) {
    if (!renderer.board) return;
    stopFocus();
    const v = renderer.viewport;
    renderer.camera = zoomAt(renderer.camera, scale, x ?? v.x + v.width / 2,
        y ?? v.y + v.height / 2, v, renderer.baseBoard);
    updateZoomControls();
    hoverCell = null;
    updateHoverMeta();
    paint();
}
function focusEvent(point) {
    stopFocus();
    const from = renderer.camera;
    if (!renderer.board || from.scale <= 1) return;
    const target = focusCell(from, point.x, point.y, renderer.viewport, renderer.baseBoard);
    if (target === from) return;
    const start = performance.now();
    function move(now) {
        const t = renderer.motion?.matches ? 1 : Math.min(1, (now - start) / 180);
        const mix = 1 - (1 - t) ** 3;
        renderer.camera = {...from, panX:from.panX+(target.panX-from.panX)*mix,
            panY:from.panY+(target.panY-from.panY)*mix};
        paint();
        if (t < 1) focusRequest = requestAnimationFrame(move);
    }
    move(start);
}
$('zoom-in').onclick = () => setZoom(renderer.camera.scale + .5);
$('zoom-out').onclick = () => setZoom(renderer.camera.scale - .5);
$('zoom-reset').onclick = () => setZoom(1);
canvas.addEventListener('wheel', e => {
    if (!renderer.board) return;
    e.preventDefault();
    const bounds = canvas.getBoundingClientRect();
    const pixels = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? bounds.height : 1);
    setZoom(renderer.camera.scale * Math.exp(-pixels * .002), e.clientX-bounds.left, e.clientY-bounds.top);
    hoverCell = renderer.cellAt(e.clientX,e.clientY);
    updateHoverMeta();
    paint();
}, {passive:false});
canvas.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !e.isPrimary) return;
    suppressClick = false;
    if (renderer.camera.scale <= 1) return;
    stopFocus();
    drag = {id:e.pointerId, x:e.clientX, y:e.clientY, camera:renderer.camera};
    canvas.setPointerCapture(e.pointerId);
});
function endDrag(e) {
    if (drag?.id !== e.pointerId) return;
    drag = null;
    canvas.classList.remove('is-dragging');
}
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('lostpointercapture', endDrag);
canvas.addEventListener('pointercancel', endDrag);
canvas.onclick=e=>{
    if (suppressClick) {suppressClick = false; return;}
    if (renderer.cellAt(e.clientX,e.clientY)) {
        highlightedEvent=null;
        selectUnit(renderer.hitTest(e.clientX,e.clientY));
    }
};
canvas.addEventListener('pointermove', e=>{
    if (drag?.id === e.pointerId) {
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (Math.hypot(dx, dy) > 4 || suppressClick) {
            suppressClick = true;
            canvas.classList.add('is-dragging');
            renderer.camera = clamp({...drag.camera, panX:drag.camera.panX+dx, panY:drag.camera.panY+dy},
                renderer.viewport, renderer.baseBoard);
            paint();
        }
    }
    const cell=renderer.cellAt(e.clientX,e.clientY);
    if (cell?.x===hoverCell?.x && cell?.y===hoverCell?.y) return;
    hoverCell=cell;
    updateHoverMeta();
    paint();
});
canvas.addEventListener('pointerleave', ()=>{
    hoverCell=null;
    updateHoverMeta();
    paint();
});

function setFilter(type) {
    filter=type;
    highlightedEvent=null;
    for (const button of document.querySelectorAll('[data-event-filter]')) {
        button.setAttribute('aria-pressed',String(button.dataset.eventFilter===filter));
    }
}
function eventLocation(row) {
    return {x:Number(row.dataset.eventX), y:Number(row.dataset.eventY), type:row.dataset.eventType};
}
function inspectTarget(target) {
    const row=target?.closest?.('[data-event-x]');
    highlightedEvent=row ? eventLocation(row) : null;
    const standing=target?.closest?.('#standings [data-faction]');
    const faction=standing ? Number(standing.dataset.faction) : null;
    if (previewFaction!==faction) {
        previewFaction=faction;
        paintPanels();
    }
    paint();
}
for (const host of [$('standings'), $('events'), $('broadcast-overlay')]) {
    const activeRow = target=>target?.closest?.('[data-event-x], [data-faction]');
    for (const type of ['mouseover','focusin','mouseout','focusout']) host.addEventListener(type,e=>{
        const incoming=type==='mouseover' || type==='focusin';
        const from=activeRow(incoming ? e.relatedTarget : e.target);
        const to=activeRow(incoming ? e.target : e.relatedTarget);
        if (from!==to) inspectTarget(to);
    });
}
document.addEventListener('click',e=>{
    const filterButton=e.target.closest('[data-event-filter]');
    if (filterButton) {
        setFilter(filterButton.dataset.eventFilter);
        refresh();
        return;
    }
    if (e.target.closest('#clear-selection')) {highlightedEvent=null; selectUnit(null);return;}
    const standing=e.target.closest('#standings [data-faction]');
    if (standing) {
        const faction=Number(standing.dataset.faction);
        lockedFaction=lockedFaction===faction ? null : faction;
        previewFaction=null;
        paintPanels();
        paint();
        return;
    }
    const eventRow=e.target.closest('[data-event-x]');
    if (eventRow) {highlightedEvent=eventLocation(eventRow);focusEvent(highlightedEvent);paint();}
    const jump = e.target.closest('[data-jump-tick]');
    if (jump) seek(Number(jump.dataset.jumpTick));
    const unit=e.target.closest('[data-unit-id]');
    if (unit) selectUnit(Number(unit.dataset.unitId));
    const rate=e.target.closest('[data-speed]');
    if (!rate) return;
    speed=Number(rate.dataset.speed);
    lastTime=null;
    for (const button of document.querySelectorAll('[data-speed]'))
        button.setAttribute('aria-pressed',String(button===rate));
});
for (const box of document.querySelectorAll('[data-layer]')) box.onchange=()=>{
    layers[box.dataset.layer]=box.checked;
    if (box.dataset.layer==='announcements' && replay) {highlightedEvent=null;renderAnnouncements(replay,tick,box.checked);}
    paint();
};
document.addEventListener('keydown',e=>{
    if (mode!=='replay' || !replay || e.altKey || e.ctrlKey || e.metaKey) return;
    if (['+', '=', '-', '0'].includes(e.key)) {
        e.preventDefault();
        setZoom(e.key === '0' ? 1 : renderer.camera.scale + (e.key === '-' ? -.5 : .5));
        return;
    }
    if (e.shiftKey) return;
    if (e.code==='Space') {
        if (e.target.matches('button:not([data-speed]):not([data-transport]), input[type=checkbox]')) return;
        e.preventDefault();
        if (!e.repeat) togglePlay();
        return;
    }
    if (e.key==='[' || e.key===']') {
        e.preventDefault();
        jumpEvent(e.key===']' ? 1 : -1);
        return;
    }
    const jumps={ArrowLeft:tick-1,ArrowRight:tick+1,Home:0,End:replay.frames.length-1};
    if (Object.hasOwn(jumps,e.key)) {e.preventDefault();seek(jumps[e.key]);}
});
document.addEventListener('visibilitychange',()=>{if(document.hidden) setPlaying(false);});
let dragDepth=0;
const hasFiles=e=>Array.from(e.dataTransfer?.types??[]).includes('Files');
window.addEventListener('dragenter',e=>{
    if (!hasFiles(e)) return;
    e.preventDefault();dragDepth++;$('drop-hint').hidden=false;
});
window.addEventListener('dragover',e=>{if (hasFiles(e)) {e.preventDefault();e.dataTransfer.dropEffect='copy';}});
window.addEventListener('dragleave',e=>{
    if (!dragDepth) return;
    e.preventDefault();if (--dragDepth===0) $('drop-hint').hidden=true;
});
window.addEventListener('drop',e=>{
    if (!hasFiles(e)) return;
    e.preventDefault();dragDepth=0;$('drop-hint').hidden=true;loadFile(e.dataTransfer.files[0]);
});
function resize() {
    paint();
    if (replay) drawTimeline(replay.eventIndex,filter);
}
const resizeObserver=new ResizeObserver(resize);
resizeObserver.observe(canvas);
resizeObserver.observe($('timeline-events'));
window.addEventListener('resize',resize);
const params=new URLSearchParams(location.search);
async function loadShare() {
    setMode('replay');
    return load(async signal=>{
        const match=await decodeMatch(location.hash.slice(7));
        const result=await playMatch(match,signal);
        return {match,text:result.replay,label:'分享对局'};
    });
}
window.addEventListener('hashchange',()=>{if(location.hash.startsWith('#match=')) loadShare();});
async function initialLoad() {
    if(location.hash.startsWith('#match=')) return loadShare();
    if(params.get('mode')==='workshop') {setMode('workshop');return;}
    if (params.get('mode')==='studio') {
        setMode('studio');
        return;
    }
    const requested=params.get('replay'), stats=params.get('stats'), ab=params.get('ab');
    if (requested || (!stats && !ab)) {
        const pending=requested ? loadURL(requested) : loadExample();
        const version=loadVersion;
        await pending;
        if (loadVersion!==version) return;
    }
    if (stats) {
        setMode('stats');
        const pending=loadURL(stats,false,'stats'), version=loadVersion;
        await pending;
        if (loadVersion!==version) return;
    }
    if (ab) await loadURL(ab,false,'ab');
}
$('exports').onclick=()=>{
    setPlaying(false);
    $('gif-start').value=tick;
    $('gif-end').value=Math.min(replay.frames.length-1,tick+59);
    $('gif-start').max=$('gif-end').max=replay.frames.length-1;
    $('share-url').hidden=true;$('export-note').textContent='';
    $('export-dialog').showModal();
};
$('close-export').onclick=()=>$('export-dialog').close();
$('jsonl-export').onclick=()=>download(new Blob([replayText],{type:'application/x-ndjson'}),'replay.jsonl');
$('share-match').onclick=async()=>{
    try {
        const url=new URL(location.href);url.search='';url.hash='match='+await encodeMatch(replayMatch);
        const field=$('share-url');field.hidden=false;field.value=url.href;field.select();
        await navigator.clipboard.writeText(url.href);
        $('export-note').textContent='已复制分享链接';
    } catch(e) {$('export-note').textContent=$('share-url').hidden?e.message:'请复制已选中的分享链接';}
};
$('gif-export').onclick=()=>{
    const first=$('gif-start').valueAsNumber,last=$('gif-end').valueAsNumber,fps=$('gif-fps').valueAsNumber;
    const original=tick;
    try {
        if(!Number.isInteger(first)||!Number.isInteger(last)||first<0||last<first||last>=replay.frames.length||fps<1||fps>60)
            throw Error('请检查 Tick 范围和帧率');
        const sample=document.createElement('canvas'), ratio=Math.min(1,480/Math.max(canvas.width,canvas.height));
        sample.width=Math.max(1,Math.round(canvas.width*ratio));sample.height=Math.max(1,Math.round(canvas.height*ratio));
        const ctx=sample.getContext('2d',{willReadFrequently:true});
        function* frames() {
            for(tick=first;tick<=last;tick++) {
                paint();ctx.drawImage(canvas,0,0,sample.width,sample.height);
                yield ctx.getImageData(0,0,sample.width,sample.height).data;
            }
        }
        const gif=encodeGif(sample.width,sample.height,frames(),fps);
        download(gif,'arena-'+first+'-'+last+'.gif');
        $('export-note').textContent='已导出 '+(last-first+1)+' 帧';
    } catch(e) {$('export-note').textContent=e.message;} finally {tick=original;refresh();}
};
initialLoad();
