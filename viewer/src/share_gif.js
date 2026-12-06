import matchSchema from '../../contracts/match_config.schema.json' with {type:'json'};
import {geneJSON,parseGeneDocument,normalizeSeed} from './wasm_client.js';

export const SPEC_VERSION = '2.0.0';
const limit = 256 * 1024;
const utf8 = new TextEncoder();
export const DEFAULT_RULES_PARAMS = Object.freeze({
    map_width:32, map_height:32, max_ticks:400, stop_on_last_faction_standing:true,
    initial_units_per_faction:6, max_units_per_faction:24, initial_energy:60, max_energy:150,
    vision_radius:5, signal_radius:10, signal_ttl:3, upkeep_cost:1, move_cost:2, harvest_cost:2,
    harvest_amount:14, attack_cost:4, attack_damage:28, kill_bounty:20, corpse_drop_max:30,
    broadcast_cost:2, reproduce_threshold:100, reproduce_cost:55, child_initial_energy:45,
    resource_cluster_count:8, max_cell_resource:100, regen_tile_threshold:30, regen_interval:5, regen_amount:2
});
export const PRESETS = {
    '标准均衡':{}, '资源荒漠':{resource_cluster_count:3,upkeep_cost:2,move_cost:4,regen_interval:3},
    '高频信号战':{signal_radius:20,signal_ttl:8,broadcast_cost:0},
    '大军团混战':{map_width:64,map_height:64,initial_units_per_faction:20,max_units_per_faction:80,max_ticks:800}
};
// v2 wire tables are append-only. Unknown codes cannot silently select another instruction.
const metrics='SELF_ENERGY CELL_RESOURCE TICK FACTION_UNIT_COUNT ADJACENT_FREE_CELLS VISIBLE_ENEMY_COUNT VISIBLE_ALLY_COUNT ADJACENT_ENEMY_COUNT ADJACENT_ALLY_COUNT NEAREST_ENEMY_DIST NEAREST_ENEMY_ENERGY NEAREST_ALLY_DIST NEAREST_RESOURCE_DIST MAX_VISIBLE_RESOURCE HEARD_ALLY_SIGNAL_RICH_ORE HEARD_ALLY_SIGNAL_HELP HEARD_ALLY_SIGNAL_RALLY HEARD_ALLY_SIGNAL_DANGER HEARD_ENEMY_SIGNAL_RICH_ORE HEARD_ENEMY_SIGNAL_HELP HEARD_ENEMY_SIGNAL_RALLY HEARD_ENEMY_SIGNAL_DANGER SELF_STATE SELF_REG NEAREST_ENEMY_DIR NEAREST_ALLY_DIR NEAREST_RESOURCE_DIR NEAREST_SIGNAL_DIR'.split(' ');
const operators='LT LTE EQ NEQ GTE GT'.split(' ');
const actions='IDLE MOVE HARVEST ATTACK REPRODUCE BROADCAST GUARD FOLLOW'.split(' ');
const targets='LOWEST_ENERGY_ENEMY HIGHEST_ENERGY_ENEMY NEAREST_ENEMY TOWARD_NEAREST_RESOURCE TOWARD_RICHEST_RESOURCE TOWARD_NEAREST_ENEMY TOWARD_WEAKEST_ENEMY AWAY_FROM_NEAREST_ENEMY TOWARD_NEAREST_ALLY TOWARD_MAP_CENTER RANDOM_WALK TOWARD_ALLY_SIGNAL TOWARD_ENEMY_SIGNAL NEAREST_ALLY LOWEST_ENERGY_ALLY HIGHEST_ENERGY_ALLY CURRENT_CELL NEAREST_RESOURCE ALLY_SIGNAL'.split(' ');
const signals='RICH_ORE HELP RALLY DANGER'.split(' ');
const targetKey={MOVE:'move_target',ATTACK:'attack_target',GUARD:'guard_target',FOLLOW:'follow_target'};
const ruleIds='self_defense_finish call_help_when_low flee_strong_enemy reproduce_healthy broadcast_rich_ore harvest_current_tile move_to_richest_visible follow_ally_ore_signal move_to_any_resource explore_random attack_adjacent_weakest emergency_harvest reproduce_on_surplus rally_on_spotted_enemy chase_weakest_enemy raid_enemy_ore_signal join_ally_rally opportunistic_harvest seek_food_when_hungry patrol_center patrol_random ambush_adjacent_enemy evade_when_critical reproduce_fast emit_decoy_rich_ore harvest_on_spot answer_ally_help seek_nearest_ore roam_map finish_adjacent_foe retreat_to_recover_state reproduce_when_full enter_alert_and_guard_ore escort_wounded_ally harvest_underfoot seek_ore patrol_walk'.split(' ');
const paramKeys=Object.keys(DEFAULT_RULES_PARAMS);
function requireFormat(ok) { if(!ok) throw Error('对局分享字段无效'); }
function code(table,value) { const index=table.indexOf(value);requireFormat(index>=0);return index; }
function item(table,index) { requireFormat(Number.isInteger(index) && index>=0 && index<table.length);return table[index]; }
function packCondition(c) { return [code(metrics,c.metric),code(operators,c.op),c.value]; }
function unpackCondition([m,o,value]) { return {metric:item(metrics,m),op:item(operators,o),value}; }
function trim(array) { while(array.at(-1)===null && array.length) array.pop();return array; }
function packRule(r) {
    const a=r.action, key=targetKey[a.type];
    const knownId=ruleIds.indexOf(r.id);
    return trim([knownId<0?r.id:knownId,r.priority,r.weight,code(actions,a.type),key?code(targets,a[key]):null,
        a.signal_type?code(signals,a.signal_type):null,r.conditions.length?r.conditions.map(packCondition):null,
        r.condition_groups?.map(group=>group.map(packCondition))??null,r.set_state??null,r.set_reg??null]);
}
function unpackRule([id,priority,weight,act,target,signal,conditions,groups,state,reg]) {
    requireFormat(conditions==null || (Array.isArray(conditions) && conditions.length<=8));
    requireFormat(groups==null || (Array.isArray(groups) && groups.length<=4 &&
        groups.every(group=>Array.isArray(group) && group.length<=8)));
    const type=item(actions,act), action={type};
    if(target!=null) action[targetKey[type]]=item(targets,target);
    if(signal!=null) action.signal_type=item(signals,signal);
    const r={id:typeof id==='number'?item(ruleIds,id):id,priority,weight,conditions:(conditions??[]).map(unpackCondition),action};
    if(groups!=null) r.condition_groups=groups.map(g=>g.map(unpackCondition));
    if(state!=null) r.set_state=state;
    if(reg!=null) r.set_reg=reg;
    return r;
}
function packGene(g) {
    // Read the original integer token before compacting a generation beyond JS precision.
    const generation=g.generation===undefined?null:geneJSON({generation:g.generation},0,g).slice('{"generation":'.length,-1);
    return trim([g.schema_version??null,g.id??null,g.name??null,generation,g.parent_ids??null,
        g.rationale??null,g.tags??null,g.rules?.map(packRule)??null]);
}
function unpackGene([version,id,name,generation,parents,rationale,tags,rules]) {
    const g={};
    for(const [k,v] of Object.entries({schema_version:version,id,name,generation:null,parent_ids:parents,rationale,tags}))
        if(v!=null || (k==='generation' && generation!=null)) g[k]=v;
    if(rules!=null) {requireFormat(Array.isArray(rules) && rules.length<=32);g.rules=rules.map(unpackRule);}
    let text=JSON.stringify(g);
    if(generation!=null) {
        requireFormat(typeof generation==='string' && /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(generation));
        text=text.replace('"generation":null','"generation":'+generation);
    }
    return parseGeneDocument(text);
}
function checkVersion(version) {
    if(version!==SPEC_VERSION) throw Error('对战规范不一致：载荷版本 '+String(version)+'，当前引擎版本 '+SPEC_VERSION+'。已停止自动重算');
}
function checkMatch(match) {
    requireFormat(match && Array.isArray(match.factions) && match.factions.length>=2 && match.factions.length<=6 &&
        match.rules_params && typeof match.rules_params==='object' && !Array.isArray(match.rules_params));
    const rules=match.rules_params, fields=matchSchema.$defs.rules_params_partial.properties;
    for (const [key,value] of Object.entries(rules)) {
        const path='rules_params.'+key;
        if (!Object.hasOwn(fields,key)) throw Error(path+' 是未知字段');
        const {type,minimum,maximum}=fields[key];
        if (type==='boolean') {
            if (typeof value!=='boolean') throw Error(path+' 需要布尔值');
        } else if (!Number.isSafeInteger(value) || value<minimum || value>maximum) {
            throw Error(path+' 需要 '+minimum+' 至 '+maximum+' 的整数');
        }
    }
    const effective={...DEFAULT_RULES_PARAMS,...rules};
    for (const [lower,upper] of [
        ['initial_units_per_faction','max_units_per_faction'], ['initial_energy','max_energy'],
        ['child_initial_energy','reproduce_cost'], ['child_initial_energy','max_energy']
    ]) {
        if (effective[lower]>effective[upper]) throw Error('rules_params.'+lower+' 不能超过 '+upper);
    }
    return {seed:normalizeSeed(match.seed),rules_params:rules,factions:match.factions};
}
export function arenaPackage(match) {
    const {seed,rules_params,factions}=checkMatch(match);
    const text=JSON.stringify({spec_version:SPEC_VERSION,seed,rules_params}).slice(0,-1)+
        ',"factions":['+factions.map(g=>geneJSON(g)).join(',')+']}';
    if(utf8.encode(text).length>limit) throw Error('对战包超过 256 KiB');
    return text;
}
export function readArenaPackage(text) {
    if(utf8.encode(text).length>limit) throw Error('对战包超过 256 KiB');
    const match=parseGeneDocument(text);
    checkVersion(match.spec_version);
    return checkMatch(match);
}
export async function encodeMatch(input) {
    const match=checkMatch(input);
    arenaPackage(match);
    let defaults=0;
    const overrides=[];
    for(const [k,v] of Object.entries(match.rules_params)) {
        const index=code(paramKeys,k);
        if(v===DEFAULT_RULES_PARAMS[k]) defaults+=2**index;
        else overrides.push([index,v]);
    }
    overrides.sort((a,b)=>a[0]-b[0]);
    const data={v:2,spec:SPEC_VERSION,s:match.seed,p:[defaults,...overrides],f:match.factions.map(packGene)};
    const bytes=utf8.encode(JSON.stringify(data));
    if(bytes.length>limit) throw Error('分享数据超过 256 KiB');
    const packed=new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    return btoa(Array.from(packed,b=>String.fromCharCode(b)).join('')).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}
export async function copyMatchLink(match,field) {
    field.hidden=true;
    field.value='';
    const url=new URL(location.href);
    url.search='';
    url.hash='match='+await encodeMatch(match);
    field.value=url.href;
    field.hidden=false;
    field.select();
    try {
        await navigator.clipboard.writeText(url.href);
        return '已复制分享链接';
    } catch {
        return '请复制已选中的分享链接';
    }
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
    const data=parseGeneDocument(await new Blob(parts).text());
    requireFormat(data && typeof data==='object');
    if(data.v===undefined || data.v===1) {
        if(Object.hasOwn(data,'spec')) checkVersion(data.spec);
        return checkMatch(data);
    }
    requireFormat(data.v===2);
    checkVersion(data.spec);
    requireFormat(Array.isArray(data.f) && data.f.length>=2 && data.f.length<=6 && Array.isArray(data.p));
    const [defaults,...overrides]=data.p, rules_params={};
    requireFormat(Number.isInteger(defaults) && defaults>=0 && defaults<2**paramKeys.length);
    paramKeys.forEach((k,i)=>{if(defaults & 2**i) rules_params[k]=DEFAULT_RULES_PARAMS[k];});
    for(const [i,v] of overrides) rules_params[item(paramKeys,i)]=v;
    const match=checkMatch({seed:data.s,rules_params,factions:data.f.map(unpackGene)});
    arenaPackage(match);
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
