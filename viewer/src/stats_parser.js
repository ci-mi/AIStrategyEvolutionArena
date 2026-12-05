import {schemaValidator} from './parser.js';

function numericSpellings(source) {
    const tokens = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
    return JSON.parse(source.replace(tokens, token => token.startsWith('"') ? token : JSON.stringify(token)));
}

function parseContract(text, schema, label) {
    let data, numericSource;
    const source = text.replace(/^\uFEFF/, '');
    try {
        data = JSON.parse(source);
        // Retain exact integer spellings on runtimes without reviver context (Node 18).
        numericSource = numericSpellings(source);
    } catch {
        throw Error(label + ' JSON 格式损坏');
    }
    schemaValidator(schema)(data, label, numericSource);
    return data;
}

export function parseStats(text, schema) {
    const stats = parseContract(text, schema, '统计');
    const {generations, config, summary} = stats;
    const size = config.population_size;
    if (config.elite_count > size || config.factions_per_match > size) throw Error('精英或参赛流派数超过种群大小');
    if (summary.completed_generations !== generations.length || generations.length > config.generations)
        throw Error('完成代数与记录数不符');
    let matches = 0;
    for (const [index, gen] of generations.entries()) {
        if (gen.generation !== index) throw Error('代数必须从 0 连续递增');
        if (gen.standings.length !== size) throw Error('排行数量与种群大小不符');
        const slots = new Map(gen.standings.map(r => [r.lineage_slot, r.strategy_id]));
        if (slots.size !== size || new Set(slots.values()).size !== size) throw Error('排行包含重复槽位或策略');
        if (gen.standings.some(r => r.lineage_slot >= size || r.wins + r.ties > r.matches))
            throw Error('谱系编号或胜平场次越界');
        if (gen.mutations.length !== (index ? size : 0) ||
            new Set(gen.mutations.map(m => m.lineage_slot)).size !== gen.mutations.length ||
            gen.mutations.some(m => slots.get(m.lineage_slot) !== m.resulting_strategy_id))
            throw Error('变异记录与当代谱系不符');
        matches += gen.matches_played;
    }
    if (matches !== summary.total_matches) throw Error('总对局数与分代记录不符');
    return stats;
}

export function parseBenchmark(text, schema, stats) {
    // The two disjoint null/object unions are equivalent to a nullable object.
    // The shared validator already supports that form, retaining exact uint64 tokens.
    const generation = schema.$defs.generation_benchmark;
    const properties = {...generation.properties};
    for (const key of ['vs_baselines_ffa', 'vs_hall_of_fame']) {
        const object = properties[key].oneOf.find(branch => branch.type === 'object');
        properties[key] = {...object, type: ['null', 'object']};
    }
    const contract = {...schema, $defs: {...schema.$defs, generation_benchmark: {...generation, properties}}};
    const report = parseContract(text, contract, '固定基准');
    const {config, generations, summary} = report;
    if (config.benchmark_seeds.length !== config.seeds_per_matchup ||
        generations.length !== summary.completed_generations || report.hall_of_fame.length > config.hall_of_fame_capacity)
        throw Error('基准报告的种子数、代数或名人堂容量不符');
    if (stats && (['run_id','engine_version','created_at'].some(k => stats[k] !== report[k]) ||
        config.factions_per_match !== stats.config.factions_per_match || generations.length > stats.generations.length))
        throw Error('固定基准与当前演化运行不符');
    for (const [i,g] of generations.entries()) {
        const ffa = config.factions_per_match >= 3;
        const leader = stats?.generations[i].standings[0];
        if (i !== g.generation || (leader && (g.champion_id !== leader.strategy_id || g.champion_slot !== leader.lineage_slot)) ||
            ffa !== Boolean(g.vs_baselines_ffa) || config.primary_suite !== (ffa ? 'ffa_baselines' : 'duel_baselines'))
            throw Error('基准代数、冠军或主赛制不符');
        const primary = (g.vs_baselines_ffa ?? g.vs_baselines_duel).aggregate;
        if (Object.keys(primary).some(k => primary[k] !== g.primary_metrics[k])) throw Error('主基准指标不符');
        for (const suite of [g.vs_baselines_duel, g.vs_baselines_ffa, g.vs_hall_of_fame].filter(Boolean)) {
            for (const m of [suite.aggregate, ...(suite.by_opponent ?? suite.by_lineup).map(r => r.stats)]) {
                if (m.matches !== m.wins + m.ties + m.losses ||
                    m.win_rate_ci95_low > m.win_rate || m.win_rate > m.win_rate_ci95_high)
                    throw Error('基准胜平负或置信区间不符');
            }
        }
    }
    const alerts = generations.filter(g => g.vs_hall_of_fame?.regression_alerts.length).map(g => g.generation);
    if (alerts.length !== summary.cycle_alert_generations.length ||
        alerts.some((g,i) => g !== summary.cycle_alert_generations[i])) throw Error('名人堂告警代数不符');
    return report;
}

// Sidecar documents are independently versioned; validate before replacing a loaded view.
function requireField(condition, field) {
    if (!condition) throw Error('报告字段缺失或数值无效：' + field);
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string' && value.length > 0;
const rateValue = value => Number.isFinite(value) && value >= 0 && value <= 1;
const nonnegative = value => Number.isFinite(value) && value >= 0;
const count = value => Number.isSafeInteger(value) && value >= 0;

function documentObject(text, label) {
    let data;
    try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw Error(label + ' JSON 格式损坏'); }
    requireField(object(data), label);
    return data;
}
function checkFields(row, keys, predicate) {
    requireField(object(row), '记录');
    for (const key of keys.split(' ')) requireField(predicate(row[key]), key);
}
function checkInterval(row) {
    checkFields(row, 'win_rate win_rate_ci95_low win_rate_ci95_high', rateValue);
    requireField(row.win_rate_ci95_low <= row.win_rate && row.win_rate <= row.win_rate_ci95_high, 'Wilson 95% 置信区间');
}
export function parseLLMUsage(text) {
    const u = documentObject(text, 'LLM 用量');
    requireField(['full','patch'].includes(u.protocol) && string(u.model), '协议与模型');
    checkFields(u, 'total_requests successes transport_errors budget_blocks endpoint_blocks prompt_tokens completion_tokens total_tokens total_latency_ms proposals_total first_try_accepts retried_accepts fallbacks validation_rejections', count);
    checkFields(u, 'avg_latency_ms avg_prompt_tokens avg_completion_tokens estimated_cost', nonnegative);
    checkFields(u, 'rejection_rate first_try_accept_rate', rateValue);
    checkFields(u.pricing, 'input_per_1m output_per_1m', nonnegative);
    requireField(u.pricing.currency === 'USD', '币种');
    requireField(Array.isArray(u.by_generation), '分代用量');
    for (const [i, row] of u.by_generation.entries()) {
        checkFields(row, 'generation requests rejections prompt_tokens completion_tokens total_tokens latency_ms', count);
        requireField(row.generation === i && nonnegative(row.estimated_cost), '分代编号或费用');
    }
    return u;
}

const verdicts = ['improved','regressed','flat','fallback','elite_kept'];
export function parseLineageMemory(text) {
    const m = documentObject(text, '跨代经验');
    requireField(m.schema_version === '1.0.0' && string(m.run_id) && object(m.slots), '经验库版本、运行与槽位');
    checkFields(m.best_snapshot, 'generation lineage_slot', count);
    checkFields(m.best_snapshot, 'strategy_id', string);
    checkFields(m.best_snapshot, 'avg_score', Number.isFinite);
    checkFields(m.best_snapshot, 'win_rate', rateValue);
    for (const [slot, entries] of Object.entries(m.slots)) {
        requireField(/^(0|[1-9]\d*)$/.test(slot) && Array.isArray(entries), '谱系槽位');
        let previous = 0;
        for (const row of entries) {
            checkFields(row, 'generation', count);
            requireField(row.generation > previous, '经验代数');
            previous = row.generation;
            checkFields(row, 'strategy_id parent_id origin outcome diff_summary', string);
            requireField(typeof row.rationale_brief === 'string' && Array.isArray(row.changed_rules) &&
                row.changed_rules.every(string) && verdicts.includes(row.verdict), '经验变动与判定');
            checkFields(row, 'win_rate_before win_rate_after', rateValue);
            checkFields(row, 'score_before score_after score_delta', Number.isFinite);
            requireField(Number.isFinite(row.win_rate_delta) && Math.abs(row.win_rate_delta) <= 1 &&
                (row.benchmark_win_rate === null || rateValue(row.benchmark_win_rate)), '经验胜率');
        }
    }
    return m;
}

export function parseABReport(text) {
    const a = documentObject(text, 'A/B 评测');
    requireField(a.report_type === 'llm_ab_eval' && a.schema_version === '1.0.0', 'A/B 类型与版本');
    requireField(string(a.created_at) && object(a.shared_config) && object(a.summary), '实验配置与摘要');
    const c = a.shared_config;
    requireField(count(c.generations) && c.generations >= 1 && count(c.bench_seeds) && c.bench_seeds <= 500 &&
        Array.isArray(c.benchmark_seeds) && c.benchmark_seeds.length === c.bench_seeds, '共享配置');
    // JS numbers lose the low bits of large uint64 seeds. Preserve their original decimal text for display.
    const raw = numericSpellings(text.replace(/^\uFEFF/, '')).shared_config;
    function seed(value, spelling) {
        requireField(typeof value === 'number' && /^(0|[1-9]\d{0,19})$/.test(spelling) &&
            BigInt(spelling) <= 0xffffffffffffffffn, 'uint64 种子');
        return Number.isSafeInteger(value) ? value : spelling;
    }
    c.evolution_seed = seed(c.evolution_seed, raw.evolution_seed);
    if ('bench_seed' in c) c.bench_seed = seed(c.bench_seed, raw.bench_seed);
    c.benchmark_seeds = c.benchmark_seeds.map((v,i) => seed(v,raw.benchmark_seeds[i]));
    requireField(Array.isArray(a.arms) && a.arms.length && a.summary.arm_count === a.arms.length, '实验臂数量');
    const ids = new Set();
    for (const arm of a.arms) {
        checkFields(arm, 'id label stats_path', string);
        requireField(/^[a-z\d][a-z\d_-]{0,63}$/i.test(arm.id) && !ids.has(arm.id.toLowerCase()) &&
            arm.stats_path === arm.id + '/generation_stats.json', '实验臂 ID 或子目录');
        ids.add(arm.id.toLowerCase());
        requireField(['random','llm','hybrid'].includes(arm.mutator), '演化模式');
        requireField(arm.mutator === 'random' ? arm.protocol === null && arm.model === null :
            ['patch','full'].includes(arm.protocol) && string(arm.model), '实验臂协议与模型');
        for (const metrics of [arm.final_primary, arm.best_primary]) {
            if (c.bench_seeds) checkInterval(metrics);
            else requireField(metrics === null, '基准已关闭');
        }
        requireField(c.bench_seeds ? Number.isFinite(arm.monotonic_gain) && Math.abs(arm.monotonic_gain) <= 1 :
            arm.monotonic_gain === null, '主基准增益');
        checkFields(arm, 'rejection_rate', rateValue);
        checkFields(arm, 'total_tokens', count);
        checkFields(arm, 'avg_completion_tokens avg_latency_ms estimated_cost', nonnegative);
        if (arm.mutator === 'hybrid') {
            for (const side of ['llm','random']) {
                const row = arm.hybrid_slot_comparison?.[side];
                checkFields(row, 'count', count);
                requireField(row.count ? rateValue(row.avg_win_rate) && Number.isFinite(row.avg_score) &&
                    Number.isInteger(row.best_rank) && row.best_rank >= 1 :
                    [row.avg_win_rate,row.avg_score,row.best_rank].every(v => v === null), '混合槽位对照');
                if (row.primary_benchmark !== null) checkInterval(row.primary_benchmark);
            }
        }
    }
    return a;
}

export const metricNames = {
    elo: 'Elo 等级分',
    win_rate:'胜率', avg_score:'平均分', total_kills:'总击杀', total_harvested:'总采集量',
    avg_alive_units:'平均存活单位', avg_lifespan_ticks:'平均寿命',
};

const decimal = new Intl.NumberFormat('zh-CN', {minimumFractionDigits:1, maximumFractionDigits:2, useGrouping:false});

// The chart and matrix both use percentage points for win rate.
export function formatMetric(metric, value) {
    if (metric === 'win_rate') return value.toFixed(1) + '%';
    if (metric === 'total_kills' || metric === 'total_harvested') return String(Math.round(value));
    return decimal.format(value)
        + (metric === 'avg_lifespan_ticks' ? ' Tick' : '');
}

export function lineageSeries(stats, metric) {
    return Array.from({length: stats.config.population_size}, (_, slot) =>
        stats.generations.map(gen => {
            const row = gen.standings.find(r => r.lineage_slot === slot);
            return {generation: gen.generation, row, value: metric === 'win_rate' ? 100 * row.win_rate : row[metric]};
        }));
}

export function parseMapElites(text,schema,stats) {
    const archive=parseContract(text,schema,'行为网格');
    const [width,height]=archive.grid_shape;
    const keys=new Set(archive.cells.map(c=>c.bin_y*width+c.bin_x));
    if (['run_id','created_at','engine_version'].some(k=>archive[k]!==stats[k]) ||
        archive.generations.length!==stats.generations.length ||
        archive.generations.some((g,i)=>g.generation!==stats.generations[i].generation) ||
        archive.axes.x.bins!==width || archive.axes.y.bins!==height || archive.summary.total_cells!==width*height ||
        archive.cells.some(c=>c.bin_x>=width || c.bin_y>=height) ||
        keys.size!==archive.cells.length || keys.size!==archive.summary.filled_cells)
        throw Error('网格与运行或格数不符');
    return archive;
}
