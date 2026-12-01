import {optionalArtifacts} from './optional_artifacts.js';
import {buildEvolutionReport, downloadFile} from './report_export.js';
import {lineageSeries, formatMetric, metricNames, parseBenchmark} from './stats_parser.js';
import {ruleDiff, conditionDiff} from './rule_diff.js';
import {createFactionBadge, getFactionStyle} from './factions.js';

const $ = id => document.getElementById(id);
const origins = {initial:'初始', elite:'精英保留', llm:'LLM 演化', mutated:'随机变异',
    fallback_parent:'回退父代', fallback_baseline:'回退基线'};
const outcomes = {elite_kept:'精英保留', accepted:'首次通过', retried_accepted:'重试通过',
    fallback_parent:'回退父代', fallback_baseline:'回退基线'};
const diffKinds = [['added', '新增'], ['removed', '删除'], ['modified', '修改']];
const percent = value => (value * 100).toFixed(1) + '%';
const shortOrigins = {initial:'初始', elite:'精英', llm:'LLM', mutated:'变异', fallback_parent:'回退', fallback_baseline:'回退'};

function element(tag, text, cls) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
}
function svg(tag, attributes, text) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    return node;
}

export function artifactURL(path, source) {
    const base = new URL('.', source);
    const url = new URL(path, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== base.origin ||
        !url.pathname.startsWith(base.pathname) || url.username || url.password)
        throw Error('产物路径必须位于本次运行目录内');
    return url.href;
}

const rate = value => (100 * value).toFixed(2) + '%';
const interval = m => '[' + rate(m.win_rate_ci95_low) + ', ' + rate(m.win_rate_ci95_high) + ']';

function overview(stats, benchmark) {
    const {summary} = stats;
    const card = (label, value, cls) => {
        const container = element('dl', undefined, cls);
        container.append(element('dt', label), element('dd', value));
        return container;
    };
    const context = element('div', undefined, 'evo-context');
    for (const [label, value] of [['运行', stats.run_id], ['模式', stats.mutator_mode], ['模型', stats.config.llm_model ?? '离线随机']])
        context.append(card(label, value));

    const metrics = element('div', undefined, 'evo-metrics');
    for (const [label, value] of [['完成代数', summary.completed_generations], ['对局', summary.total_matches],
        ['拦截', summary.total_validation_rejections], ['回退', summary.total_fallbacks]])
        metrics.append(card(label, value, 'evo-kpi'));

    for (const [label, champion] of [['历史最佳', summary.best_overall], ['最终冠军', summary.final_champion]]) {
        const block = card(label, '', 'evo-champion');
        const name = element('span', champion.strategy_name);
        name.prepend(createFactionBadge(champion.lineage_slot));
        block.lastElementChild.append(name, element('small', 'Gen ' + champion.generation + ' / ' + champion.strategy_id));
        metrics.append(block);
    }
    if (benchmark) {
        const best = benchmark.summary.best_by_benchmark;
        const block = card('基准最佳', '', 'evo-champion');
        block.lastElementChild.append(element('span', best.strategy_name), element('small', 'Gen ' + best.generation +
            ' / ' + rate(best.win_rate)), element('small', '95% CI ' + interval(best)));
        metrics.classList.add('with-benchmark');
        metrics.append(block);
    }
    $('overview').replaceChildren(context, metrics);
}

export function evolutionView({watch, status}) {
    let stats, source, readArtifact, generation, slot, revision = 0;
    const hidden = new Set(), files = new Map();
    const selected = () => stats.generations[generation];
    const chart = $('curve');
    const matrix = $('evo-matrix'), compare = $('compare-target');
    let reportDetails, exportData = null, excluded;
    const candidates = new Map();
    const rowAt = (gen, id) => stats.generations[gen].standings.find(r => r.lineage_slot === id);
    const current = () => rowAt(generation, slot);
    let chartWidth = 0;

    let benchmark, loadId = 0, benchmarkSchema;
    const benchChart = $('benchmark-curve');

    function benchmarkCurve() {
        if (!benchmark) return;
        const width = Math.floor(benchChart.getBoundingClientRect().width);
        if (!width) return;
        const series = $('benchmark-series').value, last = stats.generations.length - 1;
        const x = g => 45 + (last ? g / last : 0.5) * (width - 74);
        const y = v => 132 - 120 * v;
        benchChart.replaceChildren();
        benchChart.setAttribute('viewBox', '0 0 ' + width + ' 160');
        for (const value of [0, 0.5, 1]) benchChart.append(
            svg('line', {x1:45, x2:width-29, y1:y(value), y2:y(value), class:'evo-gridline'}),
            svg('text', {x:38, y:y(value)+4, 'text-anchor':'end'}, (value*100)+'%'));
        for (const g of new Set([0, last]))
            benchChart.append(svg('text', {x:x(g), y:154, 'text-anchor':'middle'}, 'Gen ' + g));
        // A missing Hall matchup breaks the series. It carries no observation at that generation.
        let segment = [];
        const points = document.createDocumentFragment();
        function drawSegment() {
            if (!segment.length) return;
            const coords = (items, key) => items.map(([g,m]) => x(g) + ',' + y(m[key])).join(' ');
            benchChart.append(svg('polygon', {class:'benchmark-band', points:coords(segment,'win_rate_ci95_high') +
                ' ' + coords([...segment].reverse(),'win_rate_ci95_low')}),
                svg('polyline', {class:'benchmark-line', points:coords(segment,'win_rate')}));
            segment = [];
        }
        for (const g of benchmark.generations) {
            const m = series === 'primary_metrics' ? g.primary_metrics : g[series]?.aggregate;
            if (!m) { drawSegment(); continue; }
            segment.push([g.generation, m]);
            const label = 'Gen ' + g.generation + ' / ' + rate(m.win_rate) + ' / 95% CI ' + interval(m);
            const node = svg('g', {role:'button', tabindex:0, 'aria-label':label, 'data-gen':g.generation,
                'aria-pressed':g.generation === generation});
            node.append(svg('title', {}, label),
                svg('line', {x1:x(g.generation), x2:x(g.generation), y1:y(m.win_rate_ci95_low),
                    y2:y(m.win_rate_ci95_high), class:'benchmark-whisker'}),
                svg('circle', {cx:x(g.generation), cy:y(m.win_rate), r:5}));
            node.onclick = () => select(g.generation, g.champion_slot);
            node.onkeydown = event => {
                if (['Enter', ' '].includes(event.key)) {
                    event.preventDefault();
                    node.onclick();
                    benchChart.querySelector('[aria-pressed=true]')?.focus();
                }
            };
            points.append(node);
        }
        drawSegment();
        $('benchmark-caption').textContent = points.childElementCount ?
            '折线为独胜率，阴影为 Wilson 95% 置信区间。每组 ' + benchmark.config.seeds_per_matchup + ' 个固定种子。' :
            '这些代尚无异构名人堂对手。';
        benchChart.append(points);
    }
    new ResizeObserver(benchmarkCurve).observe(benchChart);
    $('benchmark-series').onchange = benchmarkCurve;

    function benchmarkDetail() {
        if (!benchmark) return;
        const g = benchmark.generations[generation], rows = $('benchmark-rows');
        rows.replaceChildren();
        $('benchmark-detail').textContent = 'Gen ' + generation + (g ? ' / ' + g.champion_name + ' 对手拆解' : ' / 等待基准评测');
        function add(mode, opponent, m) {
            const row = element('tr');
            for (const value of [mode, opponent, [m.wins,m.ties,m.losses].join(' / '), rate(m.win_rate),
                interval(m), m.avg_score.toFixed(2), m.cached ? '缓存' : '实测']) row.append(element('td', value));
            rows.append(row);
        }
        for (const r of g?.vs_baselines_ffa?.by_lineup ?? []) add('混战', r.opponent_ids.join(' / '), r.stats);
        for (const r of g?.vs_baselines_duel.by_opponent ?? []) add('1v1', r.opponent_name + ' / ' + r.opponent_id, r.stats);
        for (const r of g?.vs_hall_of_fame?.by_opponent ?? []) add('名人堂', 'Gen '+r.inducted_generation+' / '+r.strategy_id, r.stats);
        const alerts = benchmark.summary.cycle_alert_generations.map(i => benchmark.generations[i]);
        $('benchmark-alert').hidden = !alerts.length;
        $('benchmark-alert').textContent = alerts.length ? '循环克制告警（对历史对手的独胜率置信上界低于 50%）：' +
            alerts.map(r => 'Gen ' + r.generation + ' / ' + r.vs_hall_of_fame.regression_alerts.join('、')).join('；') : '';
        benchmarkCurve();
    }

    async function loadBenchmark(id, read, url) {
        let response;
        try { response = await read(artifactURL('benchmark.json', url)); }
        catch { return; } // An absent optional companion is normal.
        try {
            benchmarkSchema ??= await fetch('../contracts/benchmark_report.schema.json').then(r => {
                if (!r.ok) throw Error('无法读取固定基准契约');
                return r.json();
            });
            const text = await response.text();
            if (id !== loadId) return;
            benchmark = parseBenchmark(text, benchmarkSchema, stats);
            $('benchmark-section').hidden = false;
            overview(stats, benchmark);
            benchmarkDetail();
        } catch (error) {
            if (id === loadId) status('固定基准未载入：' + error.message);
        }
    }

    function updateChartSelection() {
        const axis = chart.querySelector('.generation-guide');
        if (!axis) return;
        const last = stats.generations.length - 1;
        const x = +axis.dataset.start + (last ? generation / last : 0.5) * +axis.dataset.span;
        axis.setAttribute('x1', x);
        axis.setAttribute('x2', x);
        chart.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed', 'false');
        chart.querySelector('[data-gen="' + generation + '"][data-slot="' + slot + '"]')?.setAttribute('aria-pressed', 'true');
    }

    function curve() {
        const width = Math.floor(chart.getBoundingClientRect().width);
        if (!width || !stats) return;
        chartWidth = width;
        // Keep one SVG unit per CSS pixel, so labels retain their size on phones.
        const height = 174, top = 15, bottom = height - 29;
        chart.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
        const metric = $('metric').value;
        const series = lineageSeries(stats, metric);
        const peak = Math.max(1, ...series.map(line => line.reduce((m,p) => Math.max(m,p.value),0)));
        const integer = metric === 'total_kills' || metric === 'total_harvested';
        const max = metric === 'win_rate' ? 100 : integer ? 4 * Math.ceil(peak / 4) : peak;
        const last = stats.generations.length - 1;
        const right = width - (String(last).length * 4 + 18);
        const ticks = [0, .25, .5, .75, 1].map(ratio => {
            const value = max * ratio;
            return {ratio, label: formatMetric(metric, value)};
        });
        const left = Math.max(42, ...ticks.map(tick => tick.label.length * 8 + 12));
        const x = gen => left + (last ? gen / last : .5) * (right - left);
        const y = value => bottom - (value / max) * (bottom - top);
        chart.replaceChildren();
        for (const {ratio, label} of ticks) {
            const cy = bottom - ratio * (bottom - top);
            chart.append(svg('line', {x1:left, x2:right, y1:cy, y2:cy, class:'evo-gridline'}),
                svg('text', {x:left - 8, y:cy + 4, 'text-anchor':'end'}, label));
        }
        const divisions = Math.min(last, Math.max(1, Math.floor((right - left) / 78)));
        for (let i = 0; i <= divisions; i++) {
            const gen = divisions ? Math.round(i * last / divisions) : 0;
            chart.append(svg('text', {x:x(gen), y:height - 7, 'text-anchor':'middle'}, 'Gen ' + gen));
        }
        chart.append(svg('line', {y1:top - 5, y2:bottom + 5, 'data-start':left, 'data-span':right - left,
            class:'generation-guide', 'aria-hidden':true}));
        const nodes = document.createDocumentFragment();
        for (const [id, line] of series.entries()) {
            if (hidden.has(id)) continue;
            const {fill} = getFactionStyle(id);
            chart.append(svg('polyline', {points:line.map(p=>[x(p.generation),y(p.value)].join(',')).join(' '),
                fill:'none', stroke:fill, 'stroke-width':2}));
            for (const point of line) {
                const row = point.row;
                const title = 'Gen ' + point.generation + ' / ' + row.strategy_name + ' (' + row.strategy_id + ') / ' +
                    origins[row.origin] + ' / 第 ' + row.rank + ' 名 / ' + metricNames[metric] + ' ' + formatMetric(metric,point.value);
                const group = svg('g', {transform:'translate(' + x(point.generation) + ' ' + y(point.value) + ')',
                    tabindex:0, role:'button', 'aria-label':title, 'aria-pressed':false, 'data-gen':point.generation, 'data-slot':id});
                const badge = createFactionBadge(id, 14);
                badge.setAttribute('x', -7);
                badge.setAttribute('y', -7);
                group.style.setProperty('--lineage', fill);
                group.append(svg('title', {}, title), svg('circle', {r:10, class:'evo-node-halo'}), badge);
                group.onclick = () => select(point.generation, id);
                group.onkeydown = event => {
                    if (['Enter',' '].includes(event.key)) {event.preventDefault(); select(point.generation,id);}
                };
                nodes.append(group);
            }
        }
        chart.append(nodes);
        updateChartSelection();
    }
    new ResizeObserver(() => {
        if (stats && Math.floor(chart.getBoundingClientRect().width) !== chartWidth) curve();
    }).observe(chart);

    function updateMatrixSelection() {
        matrix.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed','false');
        matrix.querySelector('[data-matrix-gen="'+generation+'"][data-matrix-slot="'+slot+'"]')?.setAttribute('aria-pressed','true');
    }
    function renderMatrix() {
        const metric = $('metric').value;
        const series = lineageSeries(stats, metric);
        const max = Math.max(0, ...series.map(line => line.reduce((n,p) => Math.max(n,p.value),0)));
        const head = element('tr');
        head.append(element('th','谱系'));
        for (const gen of stats.generations) head.append(element('th','Gen ' + gen.generation));
        matrix.querySelector('thead').replaceChildren(head);
        const body = document.createDocumentFragment();
        for (const [id, line] of series.entries()) {
            const tr = element('tr'), label = element('th');
            label.scope = 'row';
            label.append(createFactionBadge(id), '槽 ' + id + ' / ' + line[0].row.strategy_name);
            tr.append(label);
            for (const point of line) {
                const {row, generation:g, value} = point;
                const td = element('td'), cell = element('button');
                const rank = element('span','#'+row.rank, row.rank === 1 ? 'first-rank' : '');
                cell.dataset.matrixGen = g;
                cell.dataset.matrixSlot = id;
                cell.style.setProperty('--heat', .04 + (max ? value / max : 0) * .20);
                cell.setAttribute('aria-pressed','false');
                cell.title = 'Gen '+g+' / '+row.strategy_id+' / '+metricNames[metric];
                cell.append(element('strong',formatMetric(metric,value)), rank, element('small',shortOrigins[row.origin]));
                cell.onclick = () => select(g,id);
                td.append(cell);
                tr.append(td);
            }
            body.append(tr);
        }
        matrix.querySelector('tbody').replaceChildren(body);
        updateMatrixSelection();
    }

    function legend() {
        const buttons = [...stats.generations[0].standings].sort((a,b) => a.lineage_slot - b.lineage_slot).map(row => {
            const id = row.lineage_slot, button = element('button');
            button.dataset.slot = id;
            button.append(createFactionBadge(id), document.createTextNode(id + ' / ' + row.strategy_name));
            button.setAttribute('aria-pressed', 'true');
            button.onclick = () => {
                if (hidden.has(id)) hidden.delete(id); else hidden.add(id);
                button.setAttribute('aria-pressed', String(!hidden.has(id)));
                curve();
            };
            return button;
        });
        $('legend').replaceChildren(...buttons);
    }

    async function strategy(path) {
        const url = artifactURL(path, source);
        if (!files.has(url)) files.set(url, readArtifact(url).then(response => response.json()).catch(error => {files.delete(url); throw error;}));
        return files.get(url);
    }
    function buildCompareOptions() {
        candidates.clear();
        excluded = null;
        const auto = element('option','主父代（自动）');
        auto.value = 'auto';
        compare.replaceChildren(auto);
        for (const gen of stats.generations) {
            const group = element('optgroup');
            group.label = 'Gen ' + gen.generation;
            compare.append(group);
            for (const row of gen.standings) {
                const opt = element('option','Gen '+gen.generation+' / 槽 '+row.lineage_slot+' / '+row.strategy_name+' ('+row.strategy_id+')');
                opt.value = gen.generation + ':' + row.lineage_slot;
                group.append(opt);
                candidates.set(opt.value,{group,opt});
            }
        }
    }

    function excludeCurrent() {
        const key = generation + ':' + slot;
        if (excluded?.opt.value === key) return;
        if (compare.value === key) compare.value = 'auto';
        if (excluded) excluded.group.append(excluded.opt);
        excluded = candidates.get(key);
        excluded.opt.remove();
    }

    async function details(row, mutation) {
        const version = ++revision;
        const panel = $('rule-details');
        panel.replaceChildren();
        const manual = compare.value !== 'auto';
        const parent = manual ? rowAt(...compare.value.split(':').map(Number)) :
            stats.generations[generation-1]?.standings.find(r=>r.strategy_id===mutation?.parent_ids[0]);
        const label = parent ? parent.strategy_id + ' → ' + row.strategy_id : '';
        const context = {manual, label};
        const missing = '跨策略明细对比需要配套策略文件（请通过本地 HTTP 服务打开运行目录）';
        if (manual) $('diff-summary').replaceChildren(element('p', label));
        exportData = null;
        const button = $('export-strategy');
        button.disabled = true;
        button.title = '当前来源未提供配套策略文件';
        if (source) strategy(row.strategy_path).then(data => {
            if (version === revision && data.id === row.strategy_id) {
                exportData = data;
                button.disabled = false;
                button.title = row.strategy_id + '.json';
            }
        }).catch(() => {});
        if (!manual && !mutation) return context;
        if (!source || !parent) {
            context.note = panel.textContent = manual ? missing : '当前来源未提供配套策略文件，已展示概要差异。';
            return context;
        }
        panel.textContent = '正在读取配套策略文件…';
        try {
            const [before, after] = await Promise.all([strategy(parent.strategy_path),strategy(row.strategy_path)]);
            if (before.id !== parent.strategy_id || after.id !== row.strategy_id) throw Error('策略 ID 不匹配');
            const diff = ruleDiff(before, after);
            context.diff = diff;
            if (version !== revision) return context;
            if (manual) {
                for (const [kind, caption] of diffKinds)
                    $('diff-summary').append(element('span',caption+' / '+diff[kind].length,kind));
            }
            panel.replaceChildren();
            for (const [kind, label] of diffKinds) {
                for (const rule of diff[kind]) {
                    const article = element('article');
                    article.append(element('strong', label + ' / ' + rule.id, kind));
                    if (kind === 'modified') {
                        for (const change of rule.changes) {
                            article.append(element('div', change.field, 'evo-diff-field'));
                            const edits = change.field === 'conditions' ? conditionDiff(change.before,change.after) : [change];
                            if (!edits.length) article.append(element('small','条件顺序调整'));
                            for (const edit of edits) {
                                if (edit.before !== undefined) article.append(element('pre','− '+JSON.stringify(edit.before),'removed'));
                                if (edit.after !== undefined) article.append(element('pre','+ '+JSON.stringify(edit.after),'added'));
                            }
                        }
                    } else article.append(element('pre', JSON.stringify(rule,null,2), kind));
                    panel.append(article);
                }
            }
            if (!panel.childElementCount) panel.textContent = '已核对两份策略，规则定义一致。';
        } catch {
            context.note = manual ? missing : '配套策略文件不可用，已保留概要差异。';
            if (version === revision) panel.textContent = context.note;
        }
        return context;
    }

    function select(gen, id) {
        const rebuild = gen !== generation;
        generation = gen;
        slot = id;
        $('generation').value = String(gen);
        const record = selected();
        $('watch').disabled = !record.representative_replay;
        const rows = $('audit-rows');
        if (rebuild) {
            rows.replaceChildren();
            for (const row of record.standings) {
                const mutation = record.mutations.find(item => item.lineage_slot === row.lineage_slot);
                const tr = element('tr');
                tr.dataset.slot = row.lineage_slot;
                tr.onclick = () => select(gen, row.lineage_slot);
                const pick = element('button');
                pick.append(createFactionBadge(row.lineage_slot), element('span', row.strategy_name), element('small', '槽 ' + row.lineage_slot));
                const name = element('td'), origin = element('td'), errors = element('td');
                name.append(pick);
                origin.append(element('span', origins[row.origin], 'origin origin-' + row.origin));
                for (const err of mutation?.rejection_reasons ?? []) errors.append(element('div',err));
                if (!errors.childElementCount) errors.append('—');
                tr.append(element('td', row.rank), name, origin, element('td', percent(row.win_rate)), element('td', row.avg_score.toFixed(2)),
                    element('td',mutation ? outcomes[mutation.outcome]+' / '+mutation.attempts : '初始种群'), errors);
                rows.append(tr);
            }
        }
        for (const tr of rows.children) {
            const active = Number(tr.dataset.slot) === slot;
            tr.setAttribute('aria-selected', String(active));
            tr.querySelector('button').setAttribute('aria-pressed', String(active));
        }
        if (hidden.delete(slot)) {
            $('legend').querySelector('[data-slot="'+slot+'"]').setAttribute('aria-pressed','true');
            curve();
        }
        updateChartSelection();
        updateMatrixSelection();
        if (rebuild) benchmarkDetail();
        excludeCurrent();
        const row = record.standings.find(entry => entry.lineage_slot === slot);
        const mutation = record.mutations.find(item => item.lineage_slot === slot);
        const parents = mutation?.parent_ids.join(', ') || row.parent_ids.join(', ') || '初始种群';
        $('ancestry').replaceChildren(createFactionBadge(slot), element('span', parents + ' → ' + row.strategy_id),
            element('span', origins[row.origin], 'origin origin-' + row.origin));
        if (mutation) $('ancestry').append(element('span', outcomes[mutation.outcome]));
        $('rationale').textContent = row.rationale;
        const summary = $('diff-summary');
        summary.replaceChildren();
        if (mutation) {
            summary.append(element('p',mutation.diff_summary.summary_text));
            for (const [kind,label] of diffKinds)
                summary.append(element('span', label + ' / ' + (mutation.diff_summary[kind+'_rules'].join(', ') || '无'), kind));
        }
        reportDetails = details(row, mutation);
    }
    $('metric').onchange = () => {curve(); renderMatrix();};
    compare.onchange = () => select(generation,slot);
    $('export-strategy').onclick = () => {
        if (!exportData) return;
        const name = current().strategy_id + '.json';
        downloadFile(name,'application/json',JSON.stringify(exportData,null,2)+'\n');
        status('已导出策略 ' + name);
    };
    $('export-report').onclick = async () => {
        const name = stats.run_id + '_report.md';
        const report = buildEvolutionReport(stats,generation,slot,await reportDetails,benchmark);
        downloadFile(name,'text/markdown;charset=utf-8',report);
        status('已导出分析报告 ' + name);
    };
    $('generation').onchange = () => select(Number($('generation').value),slot);
    $('watch').onclick = () => {
        const path = selected().representative_replay;
        if (!source) return status('请拖入本代回放文件 '+path);
        try { watch(artifactURL(path,source),readArtifact); } catch (error) { status(error.message,true); }
    };
    return (nextStats, url, indexed) => {
        stats = nextStats; source = url; readArtifact = url ? optionalArtifacts(url,indexed) : null;
        ++loadId;
        benchmark = null;
        $('benchmark-section').hidden = true;
        $('benchmark-series').value = 'primary_metrics';
        if (url && indexed) loadBenchmark(loadId, readArtifact, url);
        hidden.clear(); files.clear(); generation = undefined; chartWidth = 0;
        $('stats-empty').hidden = true; $('stats-content').hidden = false;
        overview(stats);
        $('generation').replaceChildren(...stats.generations.map(g=>{
            const node=element('option','Gen '+g.generation); node.value=g.generation; return node;
        }));
        buildCompareOptions();
        legend();
        renderMatrix();
        select(0, stats.generations[0].standings[0].lineage_slot);
        curve();
    };
}
