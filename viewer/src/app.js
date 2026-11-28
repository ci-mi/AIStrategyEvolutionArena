import {parseReplay} from './parser.js';
import {ArenaRenderer} from './renderer.js';
import {renderPanels} from './panels.js';

const $ = id => document.getElementById(id);
const canvas = $('map');
const renderer = new ArenaRenderer(canvas);
const layers = {signals:true, regen:true, events:true, ranges:true};
const examples = ['../engine/build/reproducibility/replay-1.jsonl', '../contracts/examples/sample_replay.jsonl'];
let replay=null, tick=0, selectedId=null, tab='live';
let playing=false, speed=1, lastTime=null, remainder=0, animation=0;
let loadVersion=0, controller=null, schemaPromise=null;

function status(message, error=false) {
    $('status').textContent=message;
    $('status').title=message;
    $('status').classList.toggle('error',error);
}
function paint() {
    renderer.draw(replay,tick,selectedId,layers);
}
function refresh() {
    if (!replay) return;
    const frame=replay.frames[tick];
    const last=replay.frames.length-1;
    $('timeline').value=String(tick);
    $('timeline').disabled=last===0;
    $('tick').textContent=String(tick);
    $('tick-total').textContent=' / '+last;
    $('population').textContent='存活 '+frame.units.length;
    $('event-count').textContent=frame.events.length+' 条';
    $('first').disabled=$('back').disabled=tick===0;
    $('next').disabled=$('last').disabled=tick===last;
    $('play').disabled=last===0;
    paint();
    renderPanels(replay,tick,selectedId,tab);
}
function setPlaying(on) {
    cancelAnimationFrame(animation);
    playing=on;
    lastTime=null;
    remainder=0;
    $('play').textContent=on ? 'Ⅱ 暂停' : '▶ 播放';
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
        tick=Math.min(tick+steps,replay.frames.length-1);
        refresh();
        if (tick===replay.frames.length-1) {setPlaying(false);return;}
    }
    animation=requestAnimationFrame(advance);
}
function togglePlay() {
    if (!replay || replay.frames.length<2) return;
    if (!playing && tick===replay.frames.length-1) {tick=0;refresh();}
    setPlaying(!playing);
}
function seek(to) {
    if (!replay) return;
    setPlaying(false);
    tick=Math.max(0,Math.min(replay.frames.length-1,to));
    refresh();
}
function selectUnit(id) {
    if (!replay || id===null) return;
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
    if (replay) renderPanels(replay,tick,selectedId,tab);
}
async function fetchText(url,signal) {
    const response=await fetch(url,{signal});
    if (!response.ok) throw new Error('读取失败（HTTP '+response.status+'）');
    return response.text();
}
function schema() {
    if (!schemaPromise) schemaPromise=fetchText('../contracts/replay_frame.schema.json')
        .then(text=>JSON.parse(text)).catch(error=>{schemaPromise=null;throw error;});
    return schemaPromise;
}
async function load(read) {
    const version=++loadVersion;
    controller?.abort();
    controller=new AbortController();
    setPlaying(false);
    status('正在读取回放…');
    try {
        const [{text,label},contract]=await Promise.all([read(controller.signal),schema()]);
        if (version!==loadVersion) return;
        const parsed=parseReplay(text,contract);
        replay=parsed;
        tick=0;
        selectedId=null;
        $('empty').hidden=true;
        $('seed').textContent=replay.seedText;
        const p=replay.header.rules_params;
        $('dimensions').textContent=p.map_width+' × '+p.map_height;
        $('timeline').max=String(replay.frames.length-1);
        selectTab('live');
        refresh();
        status(label+' ｜ '+replay.frames.length+' 帧');
    } catch (error) {
        if (version!==loadVersion) return;
        status('回放加载失败：'+error.message+(replay?'。保留当前回放。':''),true);
    }
}
function loadExample() {
    return load(async signal=>{
        try {return {text:await fetchText(examples[0],signal),label:'引擎示例回放'};}
        catch(error) {
            if (signal.aborted) throw error;
            return {text:await fetchText(examples[1],signal),label:'引擎回放不可用，已载入契约示例'};
        }
    });
}
function loadFile(file) {
    if (file) return load(async()=>({text:await file.text(),label:file.name}));
}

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
canvas.onclick=e=>selectUnit(renderer.hitTest(e.clientX,e.clientY));
document.addEventListener('click',e=>{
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
    paint();
};
document.addEventListener('keydown',e=>{
    if (!replay || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.code==='Space') {
        if (e.target.matches('button:not([data-speed]):not([data-transport]), input[type=checkbox]')) return;
        e.preventDefault();
        if (!e.repeat) togglePlay();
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
new ResizeObserver(paint).observe(canvas);
window.addEventListener('resize',paint);
const requested=new URLSearchParams(location.search).get('replay');
if (requested) {
    load(async signal=>{
        const url=new URL(requested,location.href);
        if (!['http:','https:'].includes(url.protocol)) throw new Error('回放 URL 需要使用 HTTP 或 HTTPS');
        return {text:await fetchText(url,signal),label:url.pathname.split('/').pop()||'URL 回放'};
    });
} else loadExample();
