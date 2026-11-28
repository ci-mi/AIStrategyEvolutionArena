import {schemaValidator} from './parser.js';

export function parseStats(text, schema) {
    let stats, numericSource;
    const source = text.replace(/^\uFEFF/, '');
    try {
        stats = JSON.parse(source);
        // Retain exact integer spellings on runtimes without reviver context (Node 18).
        const tokens = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
        numericSource = JSON.parse(source.replace(tokens, token => token.startsWith('"') ? token : JSON.stringify(token)));
    } catch {
        throw Error('统计 JSON 格式损坏');
    }
    schemaValidator(schema)(stats, '统计', numericSource);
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
