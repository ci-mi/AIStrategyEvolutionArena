import {schemaValidator} from './parser.js';

function parseContract(text, schema, label) {
    let data, numericSource;
    const source = text.replace(/^\uFEFF/, '');
    try {
        data = JSON.parse(source);
        // Retain exact integer spellings on runtimes without reviver context (Node 18).
        const tokens = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
        numericSource = JSON.parse(source.replace(tokens, token => token.startsWith('"') ? token : JSON.stringify(token)));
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

export const metricNames = {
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
