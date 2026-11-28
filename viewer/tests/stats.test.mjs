import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {parseStats, lineageSeries} from '../src/stats_parser.js';
import {ruleDiff,conditionDiff} from '../src/rule_diff.js';

const read = file => readFileSync(new URL('../../contracts/'+file,import.meta.url),'utf8');
const schema = JSON.parse(read('generation_stats.schema.json'));
const sample = read('examples/sample_generation_stats.json');
const parse = text => parseStats(text,schema);

test('契约示例与按槽位而非排名连接的曲线',()=>{
    const stats = parse(sample);
    for (const metric of ['win_rate','avg_score']) {
        const lines = lineageSeries(stats,metric);
        assert.equal(lines.length,3);
        for (const [slot,line] of lines.entries()) {
            assert.equal(line.length,2);
            assert(line.every(p=>p.row.lineage_slot===slot && p.value===p.row[metric]*(metric==='win_rate'?100:1)));
        }
    }
});

for (const [name,change] of [
    ['未知字段',s=>s.config.extra=1],['模型名过长',s=>s.config.llm_model='a'.repeat(129)],
    ['代号跳跃',s=>s.generations[1].generation=2],['排行缺失',s=>s.generations[0].standings.pop()],
    ['总对局数',s=>s.summary.total_matches++],['胜率越界',s=>s.generations[0].standings[0].win_rate=1.1],
    ['未知来源',s=>s.generations[0].standings[0].origin='other'],
    ['重复变异槽位',s=>s.generations[1].mutations[0]=s.generations[1].mutations[1]]
]) test('拒绝'+name,()=>{
    const data=JSON.parse(sample); change(data);
    assert.throws(()=>parse(JSON.stringify(data)));
});
test('损坏 JSON、精确整数与 uint64 上界',()=>{
    assert.throws(()=>parse('{'),/JSON/);
    for (const seed of ['18446744073709551616','1.0000000000000000001','-1'])
        assert.throws(()=>parse(sample.replace('"evolution_seed": 2026','"evolution_seed": '+seed)));
    parse(sample.replace('"evolution_seed": 2026','"evolution_seed": 18446744073709551615'));
});
test('完整规则增删和逐字段修改；对象键顺序不影响比较',()=>{
    const r={id:'r',priority:2,weight:1,conditions:[{metric:'TICK',op:'LT',value:12}],action:{type:'IDLE'}};
    const edited={...r,priority:4,weight:5,conditions:[],action:{type:'HARVEST'}};
    const added={...r,id:'new'},removed={...r,id:'old'};
    const diff=ruleDiff({rules:[r,removed]},{rules:[added,edited]});
    assert.deepEqual(diff.added,[added]); assert.deepEqual(diff.removed,[removed]);
    assert.deepEqual(diff.modified,[{id:'r',changes:['priority','weight','conditions','action'].map(field=>
        ({field,before:r[field],after:edited[field]}))}]);
    const reordered={...r,conditions:[{value:12,op:'LT',metric:'TICK'}]};
    assert.deepEqual(ruleDiff({rules:[r]},{rules:[reordered]}).modified,[]);
});

test('逐项列出条件的删除、新增及同一传感器的阈值变化',()=>{
    const tick={metric:'TICK',op:'LT',value:10}, later={...tick,value:20};
    const energy={metric:'SELF_ENERGY',op:'GT',value:30}, food={metric:'CELL_RESOURCE',op:'GT',value:0};
    assert.deepEqual(conditionDiff([tick,energy],[food,later]),[
        {before:tick,after:later},{before:energy},{after:food}
    ]);
    assert.deepEqual(conditionDiff([tick,food],[food,tick]),[]);
});

test('舍入到 0 或 1 的越界小数仍被拒绝',()=>{
    for (const invalid of ['1.00000000000000000001','-1e-999'])
        assert.throws(()=>parse(sample.replace(/("win_rate":\s*)[\d.]+/, '$1'+invalid)),/win_rate/);
});
