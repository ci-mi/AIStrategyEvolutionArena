import {callArena, playMatch, parseGeneDocument, geneJSON} from './wasm_client.js';
import {arenaPackage, copyMatchLink, DEFAULT_RULES_PARAMS, PRESETS, download} from './share_gif.js';
import {initLadder} from './ladder_view.js';
const $=id=>document.getElementById(id);
const files=['miner_coop','raider_aggro','nomad_scout','v2/sentinel_fsm','champions/t13_swiss','champions/t13_llm'];
function node(tag,text) { const el=document.createElement(tag); if(text!==undefined) el.textContent=text; return el; }
function button(label,fn) { const b=node('button',label); b.type='button'; b.onclick=fn; return b; }
function label(parent,name,control) { const l=node('label',name+' '); l.append(control); parent.append(l); return control; }
function select(values,current,fn) {
    const el=node('select');
    for(const v of values) el.add(new Option(v,v));
    el.value=current; el.onchange=()=>fn(el.value); return el;
}
function number(value,min,max,fn,optional=false) {
    const el=node('input'); el.type='number'; el.min=min; el.max=max; el.value=value??'';
    el.onchange=()=>fn(optional && el.value==='' ? undefined : el.valueAsNumber); return el;
}
export function initWorkshop(onReplay) {
    let defs,genes,gene,ready,revision=0,run,restoredRivals=[];
    let rules={};
    const message=t=>{$('work-message').textContent=t;};
    const sync=()=>{$('gene-json').value=geneJSON(gene,2); validate();};
    async function validate() {
        const seq=++revision;
        try {
            await callArena('validate',[$('gene-json').value]);
            if(seq===revision) message('策略校验通过');
        } catch(e) { if(seq===revision) message(e.message); }
    }
    function diagnostic(error,raw) {
        try { JSON.parse(raw); }
        catch(syntax) {
            const offset=/position (\d+)/i.exec(syntax.message);
            if(offset) {
                const lines=raw.slice(0,Number(offset[1])).split('\n');
                return '第 '+lines.length+' 行，第 '+(lines.at(-1).length+1)+' 列 / '+syntax.message;
            }
            return syntax.message;
        }
        return error.message;
    }
    function redraw() {
        $('version').value=gene.schema_version;
        const v2=gene.schema_version==='2.0.0', cards=$('rule-cards');
        cards.replaceChildren();
        function predicates(box,items,max) {
            for(const [j,c] of items.entries()) {
                const line=node('div'); line.className='predicate';
                label(line,'传感器',select(defs[v2?'metric_v2':'metric'].enum,c.metric,v=>{c.metric=v;sync();}));
                label(line,'比较',select(defs.operator.enum,c.op,v=>{c.op=v;sync();}));
                label(line,'阈值',number(c.value,-1000,10000,v=>{c.value=v;sync();}));
                line.append(button('删除条件',()=>{items.splice(j,1);redraw();}));box.append(line);
            }
            if(items.length<max) box.append(button('添加条件',()=>{items.push({metric:'TICK',op:'GTE',value:0});redraw();}));
        }
        for(const [i,r] of gene.rules.entries()) {
            const card=node('details'); card.className='rule-card'; card.open=i===0;
            card.append(node('summary',r.id+'　'+r.action.type));
            const fields=node('div');card.append(fields);
            const id=node('input'); id.value=r.id; id.onchange=()=>{r.id=id.value;redraw();};label(fields,'规则 ID',id);
            for(const [key,name,min] of [['priority','优先级',0],['weight','权重',1]])
                label(fields,name,number(r[key],min,100,v=>{r[key]=v;sync();}));
            for(const [name,d] of [['上移',-1],['下移',1]]) if(gene.rules[i+d])
                fields.append(button(name,()=>{[gene.rules[i+d],gene.rules[i]]=[r,gene.rules[i+d]];redraw();}));
            if(gene.rules.length>1) fields.append(button('删除规则',()=>{gene.rules.splice(i,1);redraw();}));
            const branches=defs[v2?'action_v2':'action'].oneOf;
            function choices(key,type) {
                return [...new Set(branches.filter(b=>b.properties.type.const===type && b.properties[key])
                    .flatMap(b=>defs[b.properties[key].$ref.split('/').pop()].enum))];
            }
            label(fields,'动作',select([...new Set(branches.map(b=>b.properties.type.const))],r.action.type,type=>{
                r.action={type};
                for(const key of branches.find(b=>b.properties.type.const===type).required.slice(1)) r.action[key]=choices(key,type)[0];
                redraw();
            }));
            for(const key of ['move_target','attack_target','guard_target','follow_target']) {
                const values=choices(key,r.action.type);
                if(values.length) label(fields,'目标',select(values,r.action[key],v=>{r.action[key]=v;delete r.action.signal_type;redraw();}));
            }
            if(r.action.type==='BROADCAST'||r.action.guard_target==='ALLY_SIGNAL'||r.action.move_target?.endsWith('_SIGNAL'))
                label(fields,'信号',select(r.action.type==='BROADCAST'?defs.signal_type.enum:['',...defs.signal_type.enum],
                    r.action.signal_type??'',v=>{if(v)r.action.signal_type=v;else delete r.action.signal_type;sync();}));
            card.append(node('h3','全部满足'));predicates(card,r.conditions,8);
            if(v2) {
                for(const [j,group] of (r.condition_groups||[]).entries()) {
                    const panel=node('fieldset');panel.append(node('legend','或条件组 '+(j+1)));
                    predicates(panel,group,8);
                    panel.append(button('删除此组',()=>{r.condition_groups.splice(j,1);if(!r.condition_groups.length)delete r.condition_groups;redraw();})); card.append(panel);
                }
                if((r.condition_groups?.length||0)<4) card.append(button('添加 OR 组',()=>{(r.condition_groups??=[]).push([{metric:'SELF_STATE',op:'EQ',value:0}]);redraw();}));
                for(const [key,name,min,max] of [['set_state','写入状态',0,7],['set_reg','写入寄存器',-100,1000]])
                    label(card,name,number(r[key],min,max,v=>{if(v===undefined)delete r[key];else r[key]=v;sync();},true));
            }
            cards.append(card);
        }
        sync();
    }
    async function accept(raw) { await callArena('validate',[raw]); gene=parseGeneDocument(raw);redraw(); }
    const attempt=fn=>async()=>{try{await fn();}catch(e){message(e.message);}};
    async function setup() {
        const json=async path=>{const r=await fetch(path);if(!r.ok) throw new Error('无法加载 '+path);return r.json();};
        [defs,...genes]=await Promise.all([json('../contracts/strategy.schema.json').then(s=>s.$defs),...files.map(f=>json('../contracts/examples/'+f+'.json'))]);
        genes.forEach((g,i)=>{$('template').add(new Option(g.name,i));const opt=new Option(g.name,i);opt.selected=i===1;$('opponents').add(opt);});
        for(const name of Object.keys(PRESETS)) $('trial-preset').add(new Option(name,name));
        $('trial-preset').onchange=()=>{
            rules={...PRESETS[$('trial-preset').value]};
            $('trial-width').value=rules.map_width??DEFAULT_RULES_PARAMS.map_width;
            $('trial-height').value=rules.map_height??DEFAULT_RULES_PARAMS.map_height;
        };
        gene=structuredClone(genes[0]);redraw();
        $('template').onchange=()=>{gene=structuredClone(genes[Number($('template').value)]);redraw();};
        $('gene-file').onchange=attempt(async()=>accept(await $('gene-file').files[0].text()));
        $('version').onchange=attempt(async()=>{
            try {
                if($('version').value==='2.0.0') await accept(await callArena('migrateText',[$('gene-json').value]));
                else await accept(geneJSON({...await current(),schema_version:'1.0.0'}));
            } finally { $('version').value=gene.schema_version; }
        });
        $('gene-json').oninput=()=>{const raw=$('gene-json').value;const seq=++revision;
            callArena('validate',[raw]).then(()=>{if(seq===revision){const box=$('gene-json'),pos=box.selectionStart;
                gene=parseGeneDocument(raw);redraw();box.value=raw;box.setSelectionRange(pos,pos);}},e=>{if(seq===revision)message(diagnostic(e,raw));});};
        $('add-rule').onclick=()=>{if(gene.rules.length>=32)return;let i=1;while(gene.rules.some(r=>r.id==='rule_'+i))i++;
            gene.rules.push({id:'rule_'+i,priority:50,weight:1,conditions:[],action:{type:'IDLE'}});redraw();};
        async function current(signal) {
            const raw = $('gene-json').value;
            await callArena('validate', [raw], signal);
            return parseGeneDocument(raw);
        }
        async function trialMatch(signal) {
            const challenger = await current(signal);
            const rivals=Array.from($('opponents').selectedOptions,o=>o.dataset.restored===undefined?genes[Number(o.value)]:restoredRivals[Number(o.dataset.restored)]);
            if(!rivals.length||rivals.length>5) throw new Error('请选择 1 至 5 个对手');
            return {seed:$('trial-seed').value,rules_params:{...rules,map_width:+$('trial-width').value,map_height:+$('trial-height').value},factions:[challenger,...rivals]};
        }
        $('trial-package').onclick=attempt(async()=>{
            const text=arenaPackage(await trialMatch());
            download(new Blob([text],{type:'application/json'}),'match.arena.json');
        });
        $('trial-share').onclick=attempt(async()=>{
            const field=$('trial-share-url');
            field.hidden=true;
            message(await copyMatchLink(await trialMatch(),field));
        });
        $('trial').onclick=attempt(async()=>{
            run?.abort();run=new AbortController();
            const match=await trialMatch(run.signal);
            message('对局进行中');const result=await playMatch(match,run.signal);await onReplay(match,result.replay);
        });
        $('cancel-trial').onclick=()=>run?.abort();
        $('rival-file').onchange=attempt(async()=>{for(const file of $('rival-file').files){
            const raw=await file.text();await callArena('validate',[raw]);const g=parseGeneDocument(raw);genes.push(g);$('opponents').add(new Option(g.name,genes.length-1));}});
        const refreshLadder=initLadder(genes.slice(0,4),current,message);
        for(const name of ['editor','ladder']) $(name+'-tab').onclick=()=>{
            $('editor-pane').hidden=name!=='editor';$('ladder-pane').hidden=name!=='ladder';
            if(name==='ladder') refreshLadder().catch(e=>message(e.message));};
    }
    return async match=>{
        try {
            ready??=setup();await ready;
            if(!match) return;
            $('editor-tab').click();
            gene=parseGeneDocument(geneJSON(match.factions[0]));
            rules={...match.rules_params};
            $('trial-width').value=rules.map_width??32;$('trial-height').value=rules.map_height??32;
            $('trial-seed').value=match.seed;
            const effective={...DEFAULT_RULES_PARAMS,...rules};
            const preset=Object.entries(PRESETS).find(([,p])=>Object.keys(effective).every(k=>effective[k]===(p[k]??DEFAULT_RULES_PARAMS[k])));
            $('trial-preset').value=preset?.[0]??'';
            $('template').selectedIndex=-1;
            const select=$('opponents');
            for(const option of [...select.options]) {
                if(option.dataset.restored!==undefined) option.remove(); else option.selected=false;
            }
            restoredRivals=match.factions.slice(1);
            restoredRivals.forEach((g,i)=>{
                const option=new Option(g.name,String(i),false,true);option.dataset.restored=i;select.add(option);
            });
            redraw();
        } catch(e) {ready=null;message(e.message);}
    };
}
