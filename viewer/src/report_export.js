import {formatMetric} from './stats_parser.js';

const kinds = [['added', '新增'], ['removed', '删除'], ['modified', '修改']];
const escapeText = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;')
    .replaceAll('>','&gt;').replace(/[\\`*_\[\]|]/g, '\\$&').replace(/[\r\n]+/g, ' ');

export function buildEvolutionReport(stats, selectedGen, selectedSlot, diffContext = {}, benchmark = null, usage = null) {
    const gen = stats.generations[selectedGen];
    const row = gen.standings.find(r => r.lineage_slot === selectedSlot);
    const mutation = gen.mutations.find(m => m.lineage_slot === selectedSlot);
    const {summary} = stats;
    const champion = r => escapeText(r.strategy_name) + '（Gen ' + r.generation + ' / ' + r.strategy_id + '）';
    const lines = ['# 演化分析报告', '', '## 运行概览', '',
        '- 运行 ID：' + stats.run_id, '- 创建时间：' + stats.created_at,
        '- 引擎版本：' + stats.engine_version, '- 演化模式：' + stats.mutator_mode,
        '- 模型：' + escapeText(stats.config.llm_model ?? '离线随机'),
        '- 种群规模：' + stats.config.population_size, '- 完成代数：' + summary.completed_generations,
        '- 对局：' + summary.total_matches, '- 校验拦截：' + summary.total_validation_rejections,
        '- 回退：' + summary.total_fallbacks, '- 历史最佳：' + champion(summary.best_overall),
        '- 最终冠军：' + champion(summary.final_champion), '', '## 各代排行', '',
        '| 代 | 名次 | 槽位 | 策略 ID | 胜率 | 平均分 | 总击杀 | 总采集量 | 平均存活单位 | 平均寿命（Tick） |',
        '|---|---:|---:|---|---:|---:|---:|---:|---:|---:|'];
    for (const g of stats.generations) {
        for (const r of [...g.standings].sort((a,b) => a.rank - b.rank))
            lines.push('| ' + [g.generation, r.rank, r.lineage_slot, r.strategy_id,
                formatMetric('win_rate',r.win_rate*100), r.avg_score, r.total_kills, r.total_harvested,
                r.avg_alive_units, r.avg_lifespan_ticks].join(' | ') + ' |');
    }
    lines.push('', '## 当前策略', '', 'Gen ' + selectedGen + ' / 槽 ' + selectedSlot + ' / ' + row.strategy_id,
        '', '父代：' + (row.parent_ids.join('，') || '初始种群'), '', '演化理由：' + escapeText(row.rationale),
        '', '## 规则差异', '');
    if (diffContext.label) lines.push(escapeText(diffContext.label), '');
    if (diffContext.diff) {
        for (const [kind, label] of kinds) {
            const rules = diffContext.diff[kind];
            lines.push('### ' + label + '（' + rules.length + '）', '');
            for (const rule of rules) lines.push('- ' + rule.id, '', '```json', JSON.stringify(rule,null,2), '```', '');
        }
    } else {
        if (!diffContext.manual && mutation) {
            lines.push(escapeText(mutation.diff_summary.summary_text), '');
            for (const [kind,label] of kinds) lines.push('- ' + label + '：' + (mutation.diff_summary[kind+'_rules'].join('，') || '无'));
        }
        lines.push(diffContext.note || (mutation ? '当前来源仅提供规则变动概要。' : '初始种群没有主父代。'));
    }
    if (benchmark) {
        const best = benchmark.summary.best_by_benchmark;
        const pct = n => (n * 100).toFixed(2) + '%';
        lines.push('', '## 固定基准评测与置信区间', '',
            '基准最佳：' + champion(best) + '，主赛制为' + (benchmark.config.primary_suite === 'ffa_baselines' ? '混战' : '1v1') +
            '，每组 ' + benchmark.config.seeds_per_matchup + ' 个固定种子。', '',
            '| 代 | 冠军 | 胜 / 平 / 负 | 独胜率 | Wilson 95% CI | 名人堂克制对手 |', '|---:|---|---|---:|---|---|');
        for (const g of benchmark.generations) {
            const m = g.primary_metrics;
            lines.push('| ' + [g.generation, g.champion_id, [m.wins,m.ties,m.losses].join(' / '), pct(m.win_rate),
                '[' + pct(m.win_rate_ci95_low) + ', ' + pct(m.win_rate_ci95_high) + ']',
                g.vs_hall_of_fame?.regression_alerts.join('，') || '无'].join(' | ') + ' |');
        }
    }
    if (usage) {
        lines.push('', '## LLM 成本与健康统计', '',
            '- 协议 / 模型：' + usage.protocol + ' / ' + escapeText(usage.model),
            '- 请求数：' + usage.total_requests + '，一次通过率 ' + (usage.first_try_accept_rate * 100).toFixed(2) +
            '%，校验拒绝率 ' + (usage.rejection_rate * 100).toFixed(2) + '%',
            '- 均次补全 ' + usage.avg_completion_tokens + ' Token，累计 ' + usage.total_tokens + ' Token',
            '- 平均耗时 ' + usage.avg_latency_ms.toFixed(2) + ' ms，预计费用 USD ' + usage.estimated_cost.toFixed(6));
    }
    return lines.join('\n').replaceAll('\u00b7',' / ') + '\n';
}

export function downloadFile(name, type, text) {
    const url = URL.createObjectURL(new Blob([text], {type}));
    try {
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        link.click();
    } finally { URL.revokeObjectURL(url); }
}
