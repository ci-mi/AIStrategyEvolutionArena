import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {parseStats, parseBenchmark, lineageSeries} from '../src/stats_parser.js';
import {buildEvolutionReport} from '../src/report_export.js';
import {ruleDiff,conditionDiff} from '../src/rule_diff.js';

const read = file => readFileSync(new URL('../../contracts/'+file,import.meta.url),'utf8');
const schema = JSON.parse(read('generation_stats.schema.json'));
const sample = read('examples/sample_generation_stats.json');
const parse = text => parseStats(text,schema);

test('契约示例与按槽位而非排名连接的曲线',()=>{
    const stats = parse(sample);
    for (const metric of ['win_rate','avg_score','total_kills','total_harvested','avg_alive_units','avg_lifespan_ticks']) {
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

test('中文报告保留各代完整排行、冠军、血缘、理由和当前基准的规则差异', () => {
    const stats = parse(sample), row = stats.generations[1].standings[0];
    const report = buildEvolutionReport(stats,1,row.lineage_slot);
    for (const s of [stats.run_id,stats.summary.final_champion.strategy_id,'校验拦截','回退',
        '平均寿命','总采集量','父代',row.rationale, '规则差异', '修改'])
        assert(report.includes(s),s);
    for (const gen of stats.generations) for (const r of gen.standings)
        assert(report.includes('| '+gen.generation+' | '+r.rank+' | '+r.lineage_slot+' | '+r.strategy_id));
    const diff = {added:[], removed:[], modified:[{id:'hold',changes:[{field:'weight',before:2,after:4}]}]};
    const cross = buildEvolutionReport(stats,1,row.lineage_slot,{manual:true,label:'A → B',diff});
    assert.match(cross,/A → B/);
    assert.match(cross,/修改（1）/);
    assert.match(cross,/"after": 4/);
    assert(!cross.includes(String.fromCharCode(183)));
    const absent = buildEvolutionReport(stats,1,row.lineage_slot,{manual:true,note:'缺少基准文件'});
    assert.match(absent,/缺少基准文件/);
    assert(!absent.includes('### 修改'));
});

const benchmarkSchema = JSON.parse(read('benchmark_report.schema.json'));
const benchmarkSample = read('examples/sample_benchmark_report.json');

test('读取固定基准契约样例及精确 uint64 上界', () => {
    const report = parseBenchmark(benchmarkSample, benchmarkSchema);
    assert.equal(report.generations[0].vs_hall_of_fame, null);
    assert.equal(report.generations[0].vs_baselines_ffa.by_lineup.length, 3);
    const replaceSeed = seed => benchmarkSample.replace('"benchmark_seed": 20260808', '"benchmark_seed": ' + seed);
    parseBenchmark(replaceSeed('18446744073709551615'), benchmarkSchema);
    assert.throws(() => parseBenchmark(replaceSeed('18446744073709551616'), benchmarkSchema));
    assert.throws(() => parseBenchmark(benchmarkSample, benchmarkSchema, parse(sample)), /运行不符/);
});

for (const [name, change] of [
    ['未知属性', r => r.generations[0].vs_baselines_ffa.extra = true],
    ['非法可空分支', r => r.generations[0].vs_hall_of_fame = []],
    ['缺少缓存标记', r => delete r.generations[0].vs_baselines_duel.by_opponent[0].stats.cached],
    ['区间越界', r => r.generations[0].vs_baselines_duel.by_opponent[0].stats.win_rate_ci95_high = 1.1],
    ['区间反序', r => r.generations[0].vs_baselines_duel.by_opponent[0].stats.win_rate_ci95_low = .95],
    ['胜平负总数', r => r.generations[0].vs_baselines_duel.by_opponent[0].stats.matches++],
    ['主基准与赛制不符', r => r.generations[0].vs_baselines_ffa = null],
    ['名人堂告警代数不符', r => r.summary.cycle_alert_generations.push(99)],
    ['主指标不符', r => r.generations[0].primary_metrics.avg_score++],
]) test('固定基准拒绝' + name, () => {
    const data = JSON.parse(benchmarkSample);
    change(data);
    assert.throws(() => parseBenchmark(JSON.stringify(data), benchmarkSchema));
});
