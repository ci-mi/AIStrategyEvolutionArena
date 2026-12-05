import {request,studioOnline} from './studio_view.js';
import {optionalArtifacts} from './optional_artifacts.js';
import {buildEvolutionReport, downloadFile} from './report_export.js';
import {parseMapElites, lineageSeries, formatMetric, metricNames, parseBenchmark, parseLLMUsage, parseLineageMemory} from './stats_parser.js';
import {ruleDiff, conditionDiff} from './rule_diff.js';
import {createFactionBadge, getFactionStyle} from './factions.js';

const $ = id => document.getElementById(id);
const origins = {initial:'初始', crossover:'交叉', elite:'精英保留', llm:'LLM 演化', mutated:'随机变异',
    fallback_parent:'回退父代', fallback_baseline:'回退基线'};
const outcomes = {elite_kept:'精英保留', accepted:'首次通过', retried_accepted:'重试通过',
    fallback_parent:'回退父代', fallback_baseline:'回退基线'};
const diffKinds = [['added', '新增'], ['removed', '删除'], ['modified', '修改']];
const percent = value => (value * 100).toFixed(1) + '%';
const shortOrigins = {initial:'初始', crossover:'交叉', elite:'精英', llm:'LLM', mutated:'变异', fallback_parent:'回退', fallback_baseline:'回退'};

function registerBoss(button,source,file,cell) {
    button.hidden=true;
    if(!source || !studioOnline()) return;
    const url=new URL(artifactURL(file,source));
    if(url.origin!==location.origin || !url.pathname.startsWith('/studio-runs/')) return;
    button.hidden=false;
    button.onclick=async()=>{
        button.disabled=true;
        try {await request('ladder/bosses',JSON.stringify({path:decodeURIComponent(url.pathname.slice(1)),cell}));
            button.textContent='已加入天梯守关池';
        } catch(e) {button.textContent=e.message;}
        finally {button.disabled=false;}
    };
    button.textContent='加入天梯守关池';
}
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

function dataTable(headers, rows) {
    const wrap = element('div', undefined, 'evo-table');
    const table = element('table'), head = table.createTHead().insertRow(), body = table.createTBody();
    for (const label of headers) head.append(element('th', label));
    for (const values of rows) {
        const tr = body.insertRow();
        for (const value of values) {
            const cell = tr.insertCell();
            cell.append(value ?? '—');
        }
    }
    wrap.append(table);
    return wrap;
}

function renderUsage(u, stats) {
    const metrics = $('usage-metrics');
    metrics.replaceChildren();
    for (const [label, value] of [
        ['协议 / 模型', (u.protocol === 'patch' ? '补丁协议' : '全量 JSON') + ' / ' + u.model],
        ['请求',u.total_requests], ['一次通过率',rate(u.first_try_accept_rate)],
        ['校验拒绝率',rate(u.rejection_rate) + (u.rejection_rate < .1 ? ' 达标' : ' 告警')],
        ['均次补全 Token',u.avg_completion_tokens], ['累计 Token',u.total_tokens],
        ['平均耗时',u.avg_latency_ms.toFixed(1) + ' ms'], ['估算费用','USD ' + u.estimated_cost.toFixed(6)]]) {
        const card = element('dl', undefined, 'evo-kpi');
        card.append(element('dt',label), element('dd',value));
        metrics.append(card);
    }
    const input = $('input-price'), output = $('output-price');
    input.value = u.pricing.input_per_1m;
    output.value = u.pricing.output_per_1m;
    function recalculate() {
        const prices = [input.valueAsNumber, output.valueAsNumber];
        const cost = (u.prompt_tokens * prices[0] + u.completion_tokens * prices[1]) / 1e6;
        $('local-cost').textContent = prices.every(p => Number.isFinite(p) && p >= 0) && Number.isFinite(cost) ?
            '本地估算 USD ' + cost.toFixed(6) : '请输入有限非负单价';
    }
    input.oninput = output.oninput = recalculate;
    recalculate();
    $('usage-generations').replaceChildren(dataTable(['代','请求','拒绝','输入 Token','补全 Token','总 Token','耗时 ms','费用 USD'],
        u.by_generation.map(r => [r.generation,r.requests,r.rejections,r.prompt_tokens,r.completion_tokens,r.total_tokens,
            r.latency_ms,r.estimated_cost.toFixed(6)])));
    const hybrid = $('hybrid-slots');
    hybrid.replaceChildren();
    if (stats.mutator_mode === 'hybrid') {
        const originById = new Map(stats.generations[0].standings.map(r => [r.strategy_id, r.origin]));
        const rows = [];
        for (const g of stats.generations.slice(1)) {
            for (const r of g.standings) {
                const effective = r.origin === 'elite' ? (originById.get(r.strategy_id) ?? r.origin) : r.origin;
                originById.set(r.strategy_id, effective);
                rows.push({effective, row: r});
            }
        }
        const values = [['LLM 槽位','llm'],['随机槽位','mutated']].map(([label,origin]) => {
            const group = rows.filter(item => item.effective === origin || (origin === 'mutated' && item.effective === 'crossover')).map(item => item.row);
            const mean = key => group.reduce((s,r) => s + r[key],0) / group.length;
            return group.length ? [label,group.length,rate(mean('win_rate')),mean('avg_score').toFixed(2),
                Math.min(...group.map(r => r.rank))] : [label,0,'—','—','—'];
        });
        hybrid.append(dataTable(['非初始代槽位','样本数','平均胜率','均分','最佳排名'],values));
    }
    $('llm-dashboard').hidden = false;
}

const verdictNames = {improved:'有效',regressed:'退化',flat:'持平',fallback:'回退',elite_kept:'精英'};
function renderMemory(memory, slot) {
    const panel = $('lineage-memory'), entries = memory?.slots[slot] ?? [];
    panel.hidden = !entries.length;
    if (!entries.length) return panel.replaceChildren();
    panel.replaceChildren(element('h3','槽位 ' + slot + ' 的跨代经验'),dataTable(['代','判定','规则变化','分数变化','胜率变化'],
        entries.map(r => [r.generation,element('span',verdictNames[r.verdict],'origin'),
            r.changed_rules.join('，') || r.diff_summary,r.score_delta.toFixed(2),(100*r.win_rate_delta).toFixed(2)+' 个百分点'])));
}

function renderAB(report, source, indexed, openStats) {
    const section = $('ab-section'), cfg = report.shared_config;
    section.replaceChildren(element('h2','多臂固定基准评测'),element('p','演化种子 ' + cfg.evolution_seed +
        '，共 ' + cfg.generations + ' 代，每组 ' + cfg.bench_seeds + ' 个固定基准种子'));
    const format = m => m ? rate(m.win_rate) + ' ' + interval(m) : '未评测';
    const read = source ? optionalArtifacts(source,indexed) : null;
    const rows = [];
    if (cfg.bench_seeds) section.append(element('h3','最终主基准胜率与 Wilson 95% 置信区间'));
    for (const a of report.arms) {
        const m = a.final_primary;
        if (m) {
            const block = element('div', undefined, 'ab-interval');
            const plot = svg('svg',{role:'img','aria-label':a.label + ' ' + format(m)});
            const x = n => (2 + 96*n) + '%';
            const line = (x1,x2,y1,y2,cls) => svg('line',{x1,x2,y1,y2,class:cls});
            plot.append(line(x(0),x(1),14,14,'evo-gridline'),
                line(x(m.win_rate_ci95_low),x(m.win_rate_ci95_high),14,14,'benchmark-line'),
                ...[m.win_rate_ci95_low,m.win_rate_ci95_high].map(n => line(x(n),x(n),8,20,'benchmark-line')),
                svg('circle',{cx:x(m.win_rate),cy:14,r:4,fill:'currentColor'}));
            block.append(element('span',a.label),plot,element('span',format(m)));
            section.append(block);
        }
        const button = element('button','查看详情');
        button.disabled = !source;
        button.title = a.stats_path;
        if (source) {
            const url = artifactURL(a.stats_path,source);
            button.onclick = () => openStats(url,read);
        }
        rows.push([a.label,a.mutator,a.protocol ?? '—',a.model ?? '—',format(a.final_primary),format(a.best_primary),
            a.monotonic_gain == null ? '—' : rate(a.monotonic_gain),rate(a.rejection_rate),a.avg_completion_tokens,
            a.total_tokens,a.avg_latency_ms.toFixed(1),a.estimated_cost.toFixed(6),button]);
    }
    section.append(dataTable(['实验臂','模式','协议','模型','最终胜率 [95% CI]','最佳胜率 [95% CI]','增益','拒绝率',
        '均次补全 Token','总 Token','耗时 ms','费用 USD','子运行'],rows));
    for (const a of report.arms.filter(a => a.hybrid_slot_comparison)) {
        section.append(element('h3',a.label + ' 槽位对照'),dataTable(['槽位','样本','平均胜率','均分','最佳排名','最终代同基准 [95% CI]'],
            Object.entries(a.hybrid_slot_comparison).map(([k,r]) => [k === 'llm' ? 'LLM' : '随机',r.count,
                r.count ? rate(r.avg_win_rate) : '—',r.avg_score,r.best_rank,format(r.primary_benchmark)])));
    }
    if (!source) section.append(element('p','请通过 HTTP 打开报告以访问子目录中的策略详情。'));
}

export function evolutionView({watch, status, openStats}) {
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

    let usage, memory, benchmark, loadId = 0, benchmarkSchema;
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
                            article.append(element('div', ({condition_groups:'条件组（组间 OR）',set_state:'写入状态',set_reg:'写入寄存器'})[change.field]??change.field, 'evo-diff-field'));
                            const describe=v=>change.field==='condition_groups'?v.map(group=>'('+group.map(c=>c.metric+' '+c.op+' '+c.value).join(' AND ')+')').join(' OR '):JSON.stringify(v);
                            const edits = change.field === 'conditions' ? conditionDiff(change.before,change.after) : [change];
                            if (!edits.length) article.append(element('small','条件顺序调整'));
                            for (const edit of edits) {
                                if (edit.before !== undefined) article.append(element('pre','− '+describe(edit.before),'removed'));
                                if (edit.after !== undefined) article.append(element('pre','+ '+describe(edit.after),'added'));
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
        registerBoss($('register-boss'),source,row.strategy_path);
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
        renderMemory(memory,slot);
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
        const report = buildEvolutionReport(stats,generation,slot,await reportDetails,benchmark,usage);
        downloadFile(name,'text/markdown;charset=utf-8',report);
        status('已导出分析报告 ' + name);
    };
    $('generation').onchange = () => select(Number($('generation').value),slot);
    $('watch').onclick = () => {
        const path = selected().representative_replay;
        if (!source) return status('请拖入本代回放文件 '+path);
        try { watch(artifactURL(path,source),readArtifact); } catch (error) { status(error.message,true); }
    };
    async function loadCompanion(id, read, url, filename, parse, accept) {
        let response;
        try { response = await read(artifactURL(filename,url)); } catch { return; }
        try {
            const data = parse(await response.text());
            if (id === loadId) accept(data);
        } catch (error) {
            if (id === loadId) status(filename + ' 未载入：' + error.message);
        }
    }
    function drawArchive(data) {
        $('qd-section').hidden=false;
        $('qd-axes').textContent='横轴 '+data.axes.x.label+' / 纵轴 '+data.axes.y.label+'（向上递增）';
        const grid=$('qd-grid');grid.replaceChildren();
        $('qd-elite').textContent='选择已占用的生态位查看精英';
        const [width,height]=data.grid_shape;
        grid.style.gridTemplateColumns='repeat('+width+',minmax(0,1fr))';
        const cells=new Map(data.cells.map(c=>[c.bin_y*width+c.bin_x,c]));
        for(let y=height-1;y>=0;y--) for(let x=0;x<width;x++) {
            const c=cells.get(y*width+x), b=element('button',c?String(Math.round(c.fitness)):'—');
            if(c) {
                const fitness=data.cells.map(elite=>elite.fitness),min=Math.min(...fitness),max=Math.max(...fitness);
                b.style.backgroundColor='hsl(171 44% '+(19+15*(c.fitness-min)/(max-min||1))+'%)';
            }
            b.disabled=!c;b.title='('+x+', '+y+')'+(c?' '+c.strategy_name:' 空');
            if(c) b.onclick=()=>{$('qd-elite').textContent=c.strategy_name+' / '+c.strategy_id+' / Gen '+c.generation+
                ' / 槽 '+c.lineage_slot+' / 适应度 '+c.fitness+' / 胜率 '+percent(c.win_rate)+(c.elo===undefined?'':' / Elo '+c.elo);
                const button=element('button','加入天梯守关池');
                registerBoss(button,source,'map_elites.json',[x,y]);
                if(!button.hidden) $('qd-elite').append(' ',button);
            };
            grid.append(b);
        }
        const trends=$('qd-trends');trends.replaceChildren();
        for(const [field,name] of [['coverage','覆盖率'],['qd_score','QD-Score']]) {
            const values=data.generations.map(g=>g[field]), min=Math.min(0,...values),max=Math.max(0,...values);
            const plot=svg('svg',{viewBox:'0 0 200 40',role:'img','aria-label':name+' '+values.join(', ')});
            plot.append(svg('polyline',{points:values.map((v,i)=>[2+196*i/Math.max(1,values.length-1),38-36*(v-min)/(max-min||1)].join(',')).join(' '),fill:'none',stroke:'currentColor'}));
            trends.append(element('span',name+' '+(field==='coverage'?percent(values.at(-1)):values.at(-1))),plot);
        }
    }
    function showStats(nextStats, url, indexed) {
        stats = nextStats; source = url; readArtifact = url ? optionalArtifacts(url,indexed) : null;
        ++loadId;
        benchmark = usage = memory = null;
        $('qd-section').hidden=true;
        const metric=$('metric'),hasElo=stats.generations.every(g=>g.standings.every(r=>Number.isFinite(r.elo)));
        metric.querySelector('[value="elo"]')?.remove();
        if(hasElo) metric.add(new Option(metricNames.elo,'elo'));
        if(url && indexed) loadCompanion(loadId,readArtifact,url,'map_elites.json',text=>text,async text=>{
            const id=loadId;
            try {
                const schema=await fetch('../contracts/map_elites.schema.json').then(r=>r.json());
                if(id===loadId) drawArchive(parseMapElites(text,schema,stats));
            } catch(e){if(id===loadId)status(e.message);}
        });
        $('ab-section').hidden = $('llm-dashboard').hidden = true;
        if (url && indexed && stats.mutator_mode !== 'random') {
            loadCompanion(loadId,readArtifact,url,'llm_usage.json',parseLLMUsage,data => {
                if (data.model !== stats.config.llm_model) throw Error('模型与当前运行不符');
                usage = data;
                renderUsage(usage,stats);
            });
            loadCompanion(loadId,readArtifact,url,'lineage_memory.json',parseLineageMemory,data => {
                if (data.run_id !== stats.run_id) throw Error('经验与当前运行不符');
                memory = data;
                renderMemory(memory,slot);
            });
        }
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
    }
    function showAB(report, url, indexed) {
        renderAB(report,url,indexed,openStats);
        ++loadId;
        ++revision;
        $('stats-empty').hidden = $('stats-content').hidden = true;
        $('ab-section').hidden = false;
    }
    return {showStats,showAB};
}
