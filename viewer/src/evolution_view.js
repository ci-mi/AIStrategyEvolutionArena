import {optionalArtifacts} from './optional_artifacts.js';
import {lineageSeries} from './stats_parser.js';
import {ruleDiff,conditionDiff} from './rule_diff.js';

const $ = id => document.getElementById(id);
const origins = {initial:'初始', elite:'精英保留', llm:'LLM 演化', mutated:'随机变异',
    fallback_parent:'回退父代', fallback_baseline:'回退基线'};
const outcomes = {elite_kept:'精英保留', accepted:'首次通过', retried_accepted:'重试通过',
    fallback_parent:'回退父代', fallback_baseline:'回退基线'};
const percent = value => (value * 100).toFixed(1) + '%';
function element(tag, text, cls) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
}
function svg(tag, attributes, text) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key,value] of Object.entries(attributes)) node.setAttribute(key, value);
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

export function evolutionView({watch, status}) {
    let stats, source, readArtifact, generation, slot, revision = 0;
    const hidden = new Set(), files = new Map();
    const selected = () => stats.generations[generation];
    function curve() {
        const metric = $('metric').value;
        const series = lineageSeries(stats, metric);
        const max = metric === 'win_rate' ? 100 : Math.max(1, ...series.map(line => line.reduce((m,p) => Math.max(m,p.value),0)));
        const chart = $('curve');
        const x = i => 65 + (series[0].length === 1 ? .5 : i / (series[0].length - 1)) * 800;
        const y = v => 160 - v / max * 138;
        chart.replaceChildren();
        for (const ratio of [0, .5, 1]) {
            const v = max * ratio;
            chart.append(svg('line', {x1:58,x2:875,y1:y(v),y2:y(v),stroke:'#40524e'}),
                svg('text', {x:52,y:y(v)+4,'text-anchor':'end'}, Number(v.toFixed(2))));
        }
        const last = stats.generations.length - 1;
        for (const index of new Set([0, Math.floor(last/2), last]))
            chart.append(svg('text', {x:x(index), y:188, 'text-anchor':'middle'}, 'Gen '+index));
        $('legend').replaceChildren();
        for (const [id,line] of series.entries()) {
            const first = line[0].row;
            const legend = element('button', id + '　' + first.strategy_name);
            legend.style.setProperty('--lineage', first.color_hint);
            legend.setAttribute('aria-pressed', String(!hidden.has(id)));
            legend.onclick = () => { if (hidden.has(id)) hidden.delete(id); else hidden.add(id); curve(); };
            $('legend').append(legend);
            if (hidden.has(id)) continue;
            chart.append(svg('polyline', {points:line.map(p=>[x(p.generation),y(p.value)].join(',')).join(' '),
                fill:'none',stroke:first.color_hint,'stroke-width':2}));
            for (const p of line) {
                const r = p.row, cx = x(p.generation), cy = y(p.value);
                const group = svg('g', {transform:'translate('+cx+' '+cy+')', tabindex:0, role:'button'});
                const title = 'Gen '+p.generation+' / '+r.strategy_name+' ('+r.strategy_id+') / '+origins[r.origin]+
                    ' / 第 '+r.rank+' 名 / 胜率 '+percent(r.win_rate)+' / 均分 '+r.avg_score.toFixed(2);
                group.setAttribute('aria-label', title);
                const style = {stroke:r.color_hint, fill:r.origin==='initial'?'#152020':r.color_hint,'stroke-width':2};
                const shape = r.origin==='elite' ? '0,-6 6,0 0,6 -6,0' :
                    r.origin.startsWith('fallback') ? '0,-6 6,5 -6,5' : null;
                group.append(svg('title',{},title), shape ? svg('polygon',{points:shape,...style}) : svg('circle',{r:4,...style}));
                group.onclick = () => select(p.generation, id);
                group.onkeydown = event => {
                    if (['Enter',' '].includes(event.key)) {event.preventDefault(); select(p.generation,id);}
                };
                chart.append(group);
            }
        }
    }

    function strategy(path) {
        const url = artifactURL(path, source);
        if (!files.has(url)) files.set(url, readArtifact(url).then(response => response.json()).catch(error => {files.delete(url); throw error;}));
        return files.get(url);
    }
    async function details(row, mutation) {
        const version = ++revision;
        const panel = $('rule-details');
        panel.replaceChildren();
        if (!mutation) return;
        const parent = stats.generations[generation-1]?.standings.find(r=>r.strategy_id===mutation.parent_ids[0]);
        if (!source || !parent) {
            panel.textContent = '当前来源未提供配套策略文件，已展示概要差异。';
            return;
        }
        panel.textContent = '正在读取父代与子代策略…';
        try {
            const [before, after] = await Promise.all([strategy(parent.strategy_path),strategy(row.strategy_path)]);
            if (version !== revision) return;
            if (before.id !== parent.strategy_id || after.id !== row.strategy_id) throw Error('策略 ID 不匹配');
            const diff = ruleDiff(before, after);
            panel.replaceChildren();
            for (const [kind,label] of [['added','新增'],['removed','删除'],['modified','修改']]) {
                for (const rule of diff[kind]) {
                    const article = element('article');
                    article.append(element('strong',label+'　'+rule.id,kind));
                    if (kind === 'modified') {
                        for (const change of rule.changes) {
                            article.append(element('div',change.field));
                            const edits = change.field === 'conditions' ? conditionDiff(change.before,change.after) : [change];
                            if (!edits.length) article.append(element('small','条件顺序调整'));
                            for (const edit of edits) {
                                if (edit.before !== undefined) article.append(element('pre','− '+JSON.stringify(edit.before),'removed'));
                                if (edit.after !== undefined) article.append(element('pre','+ '+JSON.stringify(edit.after),'added'));
                            }
                        }
                    } else article.append(element('pre',JSON.stringify(rule,null,2)));
                    panel.append(article);
                }
            }
            if (!panel.childElementCount) panel.textContent = '已核对两份策略，规则定义一致。';
        } catch {
            if (version === revision) panel.textContent = '配套策略文件不可用，已保留概要差异。';
        }
    }

    function select(gen, id) {
        generation = gen;
        slot = id;
        $('generation').value = String(gen);
        const record = selected();
        $('watch').disabled = !record.representative_replay;
        $('audit-rows').replaceChildren();
        for (const r of record.standings) {
            const m = record.mutations.find(item=>item.lineage_slot===r.lineage_slot);
            const tr = element('tr');
            tr.setAttribute('aria-selected', String(r.lineage_slot === slot));
            const pick = element('button',r.strategy_name+' / '+r.lineage_slot);
            pick.onclick = () => select(gen,r.lineage_slot);
            const name = element('td'), origin = element('td'), errors = element('td');
            name.append(pick);
            origin.append(element('span',origins[r.origin],'origin'));
            for (const err of m?.rejection_reasons ?? []) errors.append(element('div',err));
            tr.append(element('td',r.rank),name,origin,element('td',percent(r.win_rate)),element('td',r.avg_score.toFixed(2)),
                element('td',m ? outcomes[m.outcome]+' / '+m.attempts : '初始种群'),errors);
            $('audit-rows').append(tr);
            if (r.lineage_slot !== slot) continue;
            $('ancestry').textContent = (m?.parent_ids.join(', ') || r.parent_ids.join(', ') || '初始种群')+' → '+
                r.strategy_id+'　'+origins[r.origin]+(m?' / '+outcomes[m.outcome]:'');
            $('rationale').textContent = r.rationale;
            const summary = $('diff-summary');
            summary.replaceChildren();
            if (m) {
                summary.append(element('p',m.diff_summary.summary_text));
                for (const [kind,label] of [['added','新增'],['removed','删除'],['modified','修改']])
                    summary.append(element('span',label+'　'+(m.diff_summary[kind+'_rules'].join(', ') || '无'),kind));
            }
            details(r,m);
        }
    }
    $('metric').onchange = () => {if (stats) curve();};
    $('generation').onchange = () => select(Number($('generation').value),slot);
    $('watch').onclick = () => {
        const path = selected().representative_replay;
        if (!source) return status('请拖入本代回放文件 '+path);
        try { watch(artifactURL(path,source),readArtifact); } catch (error) { status(error.message,true); }
    };
    return (nextStats, url, indexed) => {
        stats = nextStats; source = url; readArtifact = url ? optionalArtifacts(url,indexed) : null;
        hidden.clear(); files.clear();
        $('stats-empty').hidden = true; $('stats-content').hidden = false;
        const summary = stats.summary;
        const champion = r => r.strategy_name+' ('+r.strategy_id+', Gen '+r.generation+')';
        const info = [['运行',stats.run_id],['模式',stats.mutator_mode],['模型',stats.config.llm_model??'离线随机'],
            ['完成代数',summary.completed_generations],['对局',summary.total_matches],['拦截',summary.total_validation_rejections],
            ['回退',summary.total_fallbacks],['历史最佳',champion(summary.best_overall)],['最终冠军',champion(summary.final_champion)]];
        $('overview').replaceChildren(...info.map(([label,value])=>{
            const dl = element('dl'); dl.append(element('dt',label),element('dd',value)); return dl;
        }));
        $('generation').replaceChildren(...stats.generations.map(g=>{
            const node=element('option','Gen '+g.generation); node.value=g.generation; return node;
        }));
        curve(); select(0,stats.generations[0].standings[0].lineage_slot);
    };
}
