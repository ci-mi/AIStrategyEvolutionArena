import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {parseMapElites, parseStats, parseBenchmark, lineageSeries, parseLLMUsage, parseLineageMemory, parseABReport} from '../src/stats_parser.js';
import {buildEvolutionReport} from '../src/report_export.js';
import {ruleDiff,conditionDiff} from '../src/rule_diff.js';

const read = file => readFileSync(new URL('../../contracts/'+file,import.meta.url),'utf8');
const schema = JSON.parse(read('generation_stats.schema.json'));
const sample = read('examples/sample_generation_stats.json');
const parse = text => parseStats(text,schema);

const usage = {
    total_requests:2, successes:2, transport_errors:0, budget_blocks:0, endpoint_blocks:0,
    prompt_tokens:40, completion_tokens:20, total_tokens:60, total_latency_ms:12, avg_latency_ms:6,
    proposals_total:1, first_try_accepts:0, retried_accepts:1, fallbacks:0, validation_rejections:1,
    rejection_rate:.5, first_try_accept_rate:0, avg_prompt_tokens:20, avg_completion_tokens:10,
    protocol:'patch', model:'mock', pricing:{currency:'USD',input_per_1m:.25,output_per_1m:1},
    estimated_cost:.00003, by_generation:[{generation:0,requests:2,rejections:1,prompt_tokens:40,
        completion_tokens:20,total_tokens:60,latency_ms:12,estimated_cost:.00003}]
};
test('LLM 分代用量与报告导出', () => {
    assert.deepEqual(parseLLMUsage(JSON.stringify(usage)),usage);
    const report = buildEvolutionReport(parse(sample),0,0,{},null,usage);
    assert(report.includes('LLM 成本与健康统计') && report.includes('0.000030'));
    for (const change of [{protocol:'other'},{pricing:null},{rejection_rate:1.1},{total_tokens:-1},
        {by_generation:[{}]},{avg_completion_tokens:null}])
        assert.throws(()=>parseLLMUsage(JSON.stringify({...usage,...change})),/报告字段/);
});

test('跨代经验轨迹校验', () => {
    const best = {generation:0,lineage_slot:0,strategy_id:'initial',avg_score:21,win_rate:1};
    const entry = {generation:1,strategy_id:'s0_g01',parent_id:'initial',origin:'llm',outcome:'accepted',
        diff_summary:'修改 1 条',changed_rules:['~mine'],rationale_brief:'减少广播',score_before:21,score_after:23,
        score_delta:2,win_rate_before:1,win_rate_after:1,win_rate_delta:0,benchmark_win_rate:null,verdict:'flat'};
    const memory = {schema_version:'1.0.0',run_id:'demo',best_snapshot:best,slots:{0:[entry]}};
    assert.deepEqual(parseLineageMemory(JSON.stringify(memory)),memory);
    for (const edit of [{win_rate_after:2},{verdict:'unknown'},{score_delta:null},{changed_rules:{}},{generation:0}])
        assert.throws(()=>parseLineageMemory(JSON.stringify({...memory,slots:{0:[{...entry,...edit}]}})),/报告字段/);
});
test('A/B 类型、协议、缺失指标、安全子目录与 Wilson 区间', () => {
    const metrics={win_rate:.5,win_rate_ci95_low:.1,win_rate_ci95_high:.9};
    const arm={id:'offline',label:'随机',mutator:'random',protocol:null,model:null,stats_path:'offline/generation_stats.json',
        final_primary:metrics,best_primary:metrics,monotonic_gain:0,rejection_rate:0,avg_completion_tokens:0,total_tokens:0,
        avg_latency_ms:0,estimated_cost:0};
    const report={schema_version:'1.0.0',report_type:'llm_ab_eval',created_at:'2026-12-01T00:00:00Z',
        shared_config:{evolution_seed:1,generations:2,bench_seeds:1,benchmark_seeds:[2]},arms:[arm],summary:{arm_count:1}};
    assert.deepEqual(parseABReport(JSON.stringify(report)),report);
    const large = JSON.stringify(report).replace('"evolution_seed":1','"evolution_seed":18446744073709551615');
    assert.equal(parseABReport(large).shared_config.evolution_seed,'18446744073709551615');
    assert.throws(()=>parseABReport(large.replace('18446744073709551615','18446744073709551616')),/种子/);
    assert.throws(()=>parseABReport(JSON.stringify({...report,report_type:'other'})),/类型/);
    for (const edit of [{final_primary:{...metrics,win_rate_ci95_low:.6}},{stats_path:'../escape.json'},
        {mutator:'invalid'},{estimated_cost:-1},{best_primary:null}])
        assert.throws(()=>parseABReport(JSON.stringify({...report,arms:[{...arm,...edit}]})),/报告字段/);
});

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

test('MAP-Elites 档案身份、重复格与 2.0 规则变化',()=>{
    const schema=JSON.parse(read('map_elites.schema.json')),raw=read('examples/sample_map_elites.json');
    const stats=JSON.parse(raw);
    const archive=parseMapElites(raw,schema,stats);
    assert.equal(archive.cells.length,3);
    assert.throws(()=>parseMapElites(raw,schema,{...stats,engine_version:'other'}));
    const wide=structuredClone(archive);
    wide.grid_shape=[16,8]; wide.axes.x.bins=16; wide.summary.total_cells=128;
    Object.assign(wide.cells[0],{bin_x:8,bin_y:0});
    Object.assign(wide.cells[1],{bin_x:0,bin_y:1});
    assert.equal(parseMapElites(JSON.stringify(wide),schema,stats).cells.length,3);
    archive.cells[1]=archive.cells[0];
    assert.throws(()=>parseMapElites(JSON.stringify(archive),schema,stats));
    const r={id:'fsm'}, updated={...r,set_reg:12,set_state:2,condition_groups:[[{metric:'SELF_STATE',op:'EQ',value:0}]]};
    assert.deepEqual(ruleDiff({rules:[r]},{rules:[updated]}).modified[0].changes.map(c=>c.field),['condition_groups','set_state','set_reg']);
});
