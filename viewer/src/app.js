import {optionalArtifacts,hasDirectoryIndex} from './optional_artifacts.js';
import {parseStats} from './stats_parser.js';
import {evolutionView} from './evolution_view.js';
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
let loadVersion=0, controller=null, schemaPromise=null, indexedExamples=false;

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
    if (!schemaPromise) schemaPromise=fetch('../contracts/replay_frame.schema.json')
        .then(response=>{
            if (!response.ok) throw Error('无法读取回放契约');
            indexedExamples=hasDirectoryIndex(response);
            return response.json();
        }).catch(error=>{schemaPromise=null;throw error;});
    return schemaPromise;
}
let mode='replay', replayLabel='等待加载回放', statsLabel='等待加载统计', statsContract=null;
const showStats=evolutionView({watch:(url,read)=>loadURL(url,true,'replay',null,read),status});

function setMode(next) {
    mode=next;
    const stats=next==='stats';
    $('battlefield').hidden=stats;
    $('evolution').hidden=!stats;
    $('stats-loaders').hidden=!stats;
    $('replay-loaders').hidden=stats;
    document.querySelector('.seed').hidden=stats;
    $('stats-mode').setAttribute('aria-pressed',String(stats));
    $('replay-mode').setAttribute('aria-pressed',String(!stats));
    if (stats) setPlaying(false);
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

async function load(read, kind='replay', autoplay=false) {
    const version=++loadVersion;
    controller?.abort();
    controller=new AbortController();
    setPlaying(false);
    status(kind==='stats' ? '正在读取统计…' : '正在读取文件…');
    try {
        const {text,label,url,indexed}=await read(controller.signal);
        if (version!==loadVersion) return;
        if (kind==='detect') {
            const head=text.trimStart();
            let header;
            try { header=JSON.parse(head.split('\n',1)[0]); } catch { /* Pretty-printed JSON or damaged input. */ }
            kind=header?.record_type==='header' ? 'replay' :
                (/\.json$/i.test(label) || /"(generations|mutator_mode)"\s*:/u.test(head) ? 'stats' : 'replay');
        }
        if (kind==='stats') {
            statsContract ??= await fetchText('../contracts/generation_stats.schema.json').then(JSON.parse);
            if (version!==loadVersion) return;
            const parsed=parseStats(text,statsContract);
            showStats(parsed,url??null,indexed);
            statsLabel=label+' ｜ '+parsed.generations.length+' 代';
            setMode('stats');
            return true;
        }
        const contract=await schema();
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
        replayLabel=label+' ｜ '+replay.frames.length+' 帧';
        setMode('replay');
        if (autoplay && replay.frames.length>1) setPlaying(true);
        return true;
    } catch (error) {
        if (version!==loadVersion) return;
        status((kind==='stats'?'统计':'回放')+'加载失败：'+error.message+'。保留当前数据。',true);
        return false;
    }
}
function loadExample() {
    return load(async signal=>{
        try {
            await schema();
            const read=optionalArtifacts(new URL('../',location.href),indexedExamples);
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
    if (file) return load(async()=>({text:await file.text(),label:file.name}),'detect');
}

function loadURL(path, autoplay=false, kind='replay', sourceLabel=null, readArtifact=null) {
    return load(async signal=>{
        const url=new URL(path,location.href);
        if (!['http:','https:'].includes(url.protocol)) throw Error('地址需要使用 HTTP 或 HTTPS');
        const response=readArtifact ? await readArtifact(url,signal) : await fetch(url,{signal});
        if (!response.ok) throw Error('读取失败（HTTP '+response.status+'）');
        return {text:await response.text(),label:sourceLabel??url.pathname.split('/').pop(),url:response.url,indexed:hasDirectoryIndex(response)};
    },kind,autoplay);
}
$('sample-stats').onclick=()=>loadURL('../contracts/examples/sample_generation_stats.json',false,'stats','契约示例统计');
$('open-stats').onclick=()=>$('stats-file').click();
$('stats-file').onchange=()=>{const [file]=$('stats-file').files; $('stats-file').value='';loadFile(file);};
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
    if (mode!=='replay' || !replay || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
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
const params=new URLSearchParams(location.search);
async function initialLoad() {
    const requested=params.get('replay'), stats=params.get('stats');
    if (requested || !stats) {
        const pending=requested ? loadURL(requested) : loadExample();
        const version=loadVersion;
        await pending;
        if (loadVersion!==version) return;
    }
    if (stats) {
        setMode('stats');
        await loadURL(stats,false,'stats');
    }
}
initialLoad();
