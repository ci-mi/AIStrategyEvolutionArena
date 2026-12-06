import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {gzipSync,gunzipSync} from 'node:zlib';
import {encodeMatch,decodeMatch,encodeGif,DEFAULT_RULES_PARAMS,arenaPackage,readArenaPackage} from '../src/share_gif.js';
import {geneJSON,parseGeneDocument,matchArgs} from '../src/wasm_client.js';
import {updateElo} from '../src/ladder_view.js';

test('分享载荷保留中文、基因顺序和 uint64，拦截解压超限',async()=>{
    const match={seed:'18446744073709551615',rules_params:{},factions:[{name:'守卫'},{name:'矿工'}]};
    const payload=await encodeMatch(match);
    assert.match(payload,/^[A-Za-z0-9_-]+$/);
    assert.deepEqual(await decodeMatch(payload),match);
    await assert.rejects(decodeMatch(gzipSync('a'.repeat(262145)).toString('base64url')),/256 KiB/);
    await assert.rejects(encodeMatch({...match,seed:42}));
    assert.equal((await decodeMatch(await encodeMatch({...match,seed:'0'.repeat(25)+'42'}))).seed,'42');
});

test('两份基线各扩至 15 条规则，v2 的完整分享链接缩减至少 30%',async()=>{
    const factions=await Promise.all(['miner_coop','raider_aggro'].map(async name=>{
        const g=JSON.parse(await readFile(new URL('../../contracts/examples/'+name+'.json',import.meta.url),'utf8'));
        const base=g.rules.slice();
        while(g.rules.length<15) {
            const rule=structuredClone(base[g.rules.length%base.length]);
            rule.id+='_reserve';rule.priority=Math.max(0,rule.priority-1);
            g.rules.push(rule);
        }
        return g;
    }));
    const prefix='https://ci-mi.github.io/AIStrategyEvolutionArena/viewer/#match=';
    for(const rules_params of [{},{map_width:32,map_height:32},{...DEFAULT_RULES_PARAMS,signal_radius:20}]) {
        const match={seed:'18446744073709551615',rules_params,factions};
        const legacy=gzipSync(JSON.stringify(match)).toString('base64url'), packed=await encodeMatch(match);
        assert.deepEqual(await decodeMatch(legacy),match);
        await assert.rejects(decodeMatch(gzipSync(JSON.stringify({...match,spec:'1.9.0'})).toString('base64url')),/停止自动重算/);
        assert.deepEqual(await decodeMatch(packed),match);
        assert.equal(await encodeMatch(await decodeMatch(packed)),packed);
        const v1=prefix.length+legacy.length,v2=prefix.length+packed.length;
        console.log('15 rules per faction: '+v1+' -> '+v2+' chars, '+((1-v2/v1)*100).toFixed(2)+'%');
        assert(v2<=.70*v1);
        const wire=JSON.parse(gunzipSync(Buffer.from(packed,'base64url')));
        assert.equal(wire.v,2);assert.equal(wire.spec,'2.0.0');
        wire.spec='3.0.0';
        await assert.rejects(decodeMatch(gzipSync(JSON.stringify(wire)).toString('base64url')),/3\.0\.0.*2\.0\.0.*停止自动重算/);
        assert.deepEqual(readArenaPackage(arenaPackage(match)),match);
        assert.throws(()=>readArenaPackage(arenaPackage(match).replace('2.0.0','3.0.0')),/规范不一致/);
    }
});


test('全部规则字段按契约接受边界并拒绝越界、错误类型和未知字段',async()=>{
    const schema=JSON.parse(await readFile(new URL('../../contracts/match_config.schema.json',import.meta.url)));
    const fields=schema.$defs.rules_params_partial.properties;
    assert.deepEqual(Object.keys(DEFAULT_RULES_PARAMS).sort(),Object.keys(fields).sort());
    const match={seed:'42',factions:[{},{}],rules_params:{}};
    // Keep both ends of the tested field compatible with the other effective rules.
    const compatible={initial_units_per_faction:1,max_units_per_faction:100,initial_energy:10,
        max_energy:1000,child_initial_energy:1,reproduce_cost:500};
    for(const [key,field] of Object.entries(fields)) {
        const pack=value=>arenaPackage({...match,rules_params:{...compatible,[key]:value}});
        const valid=field.type==='boolean'?[false,true]:[field.minimum,field.maximum];
        const invalid=field.type==='boolean'?[0,'true',null]:
            [field.minimum-1,field.maximum+1,field.minimum+0.5,String(field.minimum),true,null,Number.MAX_SAFE_INTEGER+1];
        for(const value of valid) assert.doesNotThrow(()=>pack(value),key);
        for(const value of invalid) assert.throws(()=>pack(value),new RegExp(key));
    }
    for(const key of ['unknown','constructor','__proto__'])
        assert.throws(()=>arenaPackage({...match,rules_params:{[key]:0}}),new RegExp(key));
});

test('包读写与 v1/v2 分享都拒绝越界及合并默认值后的四种冲突',async()=>{
    const match={seed:'42',rules_params:{},factions:[{},{}]};
    const zip=data=>gzipSync(JSON.stringify(data)).toString('base64url');
    const wire=JSON.parse(gunzipSync(Buffer.from(await encodeMatch(match),'base64url')));
    const keys=Object.keys(DEFAULT_RULES_PARAMS);
    for(const [rules_params,field] of [
        [{initial_units_per_faction:21},'initial_units_per_faction'], [{map_width:999},'map_width'],
        [{initial_units_per_faction:4,max_units_per_faction:3},'initial_units_per_faction'],
        [{max_units_per_faction:5},'initial_units_per_faction'], [{max_energy:50},'initial_energy'],
        [{reproduce_cost:44},'child_initial_energy'], [{initial_energy:20,max_energy:40},'child_initial_energy']
    ]) {
        const input={...match,rules_params}, error=new RegExp(field);
        assert.throws(()=>arenaPackage(input),error);
        assert.throws(()=>readArenaPackage(JSON.stringify({...input,spec_version:wire.spec})),error);
        await assert.rejects(encodeMatch(input),error);
        await assert.rejects(decodeMatch(zip(input)),error);
        const overrides=Object.entries(rules_params).map(([key,value])=>[keys.indexOf(key),value]);
        await assert.rejects(decodeMatch(zip({...wire,p:[0,...overrides]})),error);
    }
});

test('同时更新整数百分位 Elo，平局保持原分',()=>{
    assert.deepEqual(updateElo([150000,150000],[1,2]),[151600,148400]);
    assert.deepEqual(updateElo([150000,150000,150000],[1,1,1]),[150000,150000,150000]);
});
test('GIF89a 多帧按 LZW 解码后逐像素一致，覆盖位宽切换与字典重置',async()=>{
    const width=150,height=100,frames=[];
    let seed=97;
    for(let t=0;t<2;t++) {
        const data=new Uint8Array(width*height*4);
        for(let i=0;i<data.length;i++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;data[i]=seed>>>24;}
        frames.push(data);
    }
    const b=Buffer.from(await encodeGif(width,height,frames,10).arrayBuffer());
    assert.equal(b.toString('ascii',0,6),'GIF89a');assert.equal(b.readUInt16LE(6),width);assert.equal(b.readUInt16LE(8),height);
    let p=13+768,count=0;
    function blocks(){const seq=[];while(b[p]){const n=b[p++];seq.push(b.subarray(p,p+n));p+=n;}p++;return Buffer.concat(seq);}
    while(b[p]!==59){
        if(b[p]===33){p+=2;blocks();continue;}
        assert.equal(b[p++],44);p+=4;assert.equal(b.readUInt16LE(p),width);assert.equal(b.readUInt16LE(p+2),height);
        p+=5;assert.equal(b[p++],8);
        const bytes=blocks(),pixels=[];let bit=0,bits=9,dict=[],prev;
        for(;;){
            let code=0;for(let j=0;j<bits;j++,bit++) code|=((bytes[bit>>>3]>>>(bit%8))&1)<<j;
            if(code===257)break;
            if(code===256){dict=Array.from({length:258},(_,i)=>[i]);bits=9;prev=null;continue;}
            const word=dict[code]??[...prev,prev[0]];
            pixels.push(...word);
            if(prev && dict.length<4096){dict.push([...prev,word[0]]);if(dict.length===(1<<bits)&&bits<12)bits++;}
            prev=word;
            assert(bit<=8*bytes.length);
        }
        const src=frames[count++];assert.equal(pixels.length,width*height);
        for(let i=0;i<pixels.length;i++)assert.equal(pixels[i],(src[4*i]&224)|((src[4*i+1]>>>3)&28)|(src[4*i+2]>>>6));
    }
    assert.equal(count,2);assert.equal(p,b.length-1);
});

test('工坊编辑、迁移重排与分享保留超过双精度的代数元数据',async()=>{
    const n='9'.repeat(500),raw='{"generation":'+n+',"rules":[]}',gene=parseGeneDocument(raw);
    const match={seed:'42',rules_params:{},factions:[gene,gene]};
    assert.equal(geneJSON(gene),raw);
    assert.equal(geneJSON({generation:Infinity,rules:[]},0,gene),raw);
    assert.equal(matchArgs(match)[1],'['+raw+','+raw+']');
    const restored=await decodeMatch(await encodeMatch(match));
    assert.equal(geneJSON(restored.factions[1]),raw);
});
