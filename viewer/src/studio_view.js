import {PRESETS, DEFAULT_RULES_PARAMS} from './share_gif.js';
import {createFactionBadge} from './factions.js';

const $ = id => document.getElementById(id);
const statusNames = {queued: '等待运行', running: '运行中', succeeded: '已完成', failed: '失败', cancelled: '已中止'};
const kindNames = {match: '单局对局', evolution: '多代演化'};
const isActive = job => job?.status === 'queued' || job?.status === 'running';

export const studioOnline=()=>document.querySelector('meta[name="arena-studio"]')?.content==='1';
export async function request(path, body, method=body===undefined?'GET':'POST') {
    if(!studioOnline()) throw Error('需要连接本地工作台');
    const options = body === undefined ? {method} : {
        method, headers: {'Content-Type': 'application/json'}, body
    };
    const response = await fetch('/api/' + path, {...options, cache: 'no-store'});
    const data = await response.json();
    if (!response.ok) throw Error(data.error || data.message || '请求失败（HTTP ' + response.status + '）');
    return data;
}

// Keep the decimal token intact through JSON serialization, including uint64 values above 2^53.
function withSeed(payload, field, input) {
    const value = input.trim();
    if (!/^[0-9]{1,20}$/.test(value) || BigInt(value) > 18446744073709551615n)
        throw Error('种子须为 0 至 18446744073709551615 的整数。');
    return JSON.stringify(payload).slice(0, -1) + ',"' + field + '":' + BigInt(value).toString() + '}';
}

function strategyPicker(form, maximum, onChange) {
    const choices = form.querySelector('.studio-choices');
    const lineup = form.querySelector('.studio-lineup');
    let options = [], order = [], initialized = false;
    const boxes = new Map();
    function paint() {
        for (const [path, box] of boxes) {
            box.checked = order.includes(path);
            box.disabled = !box.checked && order.length >= maximum;
        }
        if (lineup) lineup.replaceChildren(...order.map((path, index) => {
            const item = document.createElement('span');
            item.append(createFactionBadge(index), (index + 1) + ' ' + boxes.get(path).dataset.label);
            return item;
        }));
        onChange(order.length);
    }
    choices.addEventListener('change', event => {
        const box = event.target;
        order = order.filter(path => path !== box.value);
        if (box.checked && order.length < maximum) order.push(box.value);
        paint();
    });
    return {
        selected: () => [...order],
        update(next) {
            if (initialized && JSON.stringify(options) === JSON.stringify(next)) return;
            options = next;
            order = initialized ? order.filter(path => options.some(s => s.path === path)) :
                options.filter(s => s.source === 'baseline').slice(0, 3).map(s => s.path);
            initialized = true;
            boxes.clear();
            choices.replaceChildren(...options.map(strategy => {
                const label = document.createElement('label');
                label.title = strategy.path;
                const box = document.createElement('input');
                box.type = 'checkbox';
                box.name = 'strategies';
                box.value = strategy.path;
                box.dataset.label = strategy.name;
                boxes.set(strategy.path, box);
                label.append(box, strategy.name);
                return label;
            }));
            paint();
        }
    };
}

function historyList(jobs, recent, openArtifact) {
    const list = $('studio-history-list');
    const seen = new Set();
    const rows = [];
    for (const record of [...jobs.filter(job => !isActive(job)), ...recent]) {
        const {replay_url, stats_url} = record.artifacts || {};
        const key = stats_url || replay_url || record.kind + '/' + record.id;
        if (seen.has(key)) continue;
        seen.add(key);
        const row = document.createElement('li');
        const name = document.createElement('div');
        name.className = 'studio-history-name';
        const meta = document.createElement('span');
        meta.className = 'studio-history-meta';
        meta.textContent = [kindNames[record.kind], statusNames[record.status] || '历史产物'].join(' / ');
        name.append(record.run_id || record.id, meta);
        row.append(name);
        for (const [url, label, kind] of [[replay_url, '观战', 'replay'], [stats_url, '分析', 'stats']]) {
            if (!url) continue;
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = label;
            button.onclick = () => openArtifact(url, kind, record.artifacts.package_url);
            row.append(button);
        }
        rows.push(row);
    }
    if (!rows.length) {
        const empty = document.createElement('li');
        empty.textContent = '暂无运行记录';
        rows.push(empty);
    }
    list.replaceChildren(...rows);
}

export function studioView(loadURL) {
    const online = studioOnline();
    $('studio-offline').hidden = online;
    $('studio-online').hidden = !online;
    if (!online) {
        $('copy-studio-command').onclick = async () => {
            try {
                await navigator.clipboard.writeText($('studio-command').textContent);
                $('studio-copy-status').textContent = '已复制启动命令';
            } catch {
                const range = document.createRange();
                range.selectNodeContents($('studio-command'));
                const selection = window.getSelection();
                selection.removeAllRanges();
                selection.addRange(range);
                $('studio-copy-status').textContent = document.execCommand('copy') ? '已复制启动命令' : '命令已选中，请手动复制。';
            }
        };
        return {online, setVisible() {}};
    }

    const matchForm = $('studio-match-form'), evoForm = $('studio-evo-form');
    const syncProtocol = () => { $('protocol-field').hidden = evoForm.elements.mutator.value === 'random'; };
    evoForm.addEventListener('change', syncProtocol);
    let caps, current = null, jobs = [], recent = [], autoWatch = null;
    let visible = false, pending = false, timer, version = 0;
    const matchPicker = strategyPicker(matchForm, 6, updateButtons);
    const evoPicker = strategyPicker(evoForm, 64, count => {
        evoForm.elements.elite_count.max = String(Math.max(1, count, Number(evoForm.elements.population_size.value)));
        updateButtons();
    });

    evoForm.elements.population_size.oninput=()=>{
        evoForm.elements.elite_count.max=String(Math.max(evoPicker.selected().length,Number(evoForm.elements.population_size.value)));
    };
    function notice(message = '') {
        $('studio-notice').textContent = message;
        $('studio-notice').hidden = !message;
    }
    function updateButtons() {
        const busy = pending || isActive(current) || !caps?.engine_available;
        $('run-match').disabled = busy || matchPicker.selected().length < 2;
        $('run-evolution').disabled = busy || evoPicker.selected().length < 2;
        $('cancel-job').disabled = pending;
        $('studio-refresh').disabled = pending;
    }
    function environment(data) {
        caps = data;
        $('studio-engine').textContent = caps.engine_available ? '已就绪' : '未构建';
        $('studio-engine').dataset.ready = String(caps.engine_available);
        $('studio-llm').textContent = caps.llm.configured ? (caps.llm.model || '已配置') : '仅离线随机可用';
        $('studio-llm').title = caps.llm.base_url_host || '';
        $('studio-llm-hint').hidden = caps.llm.configured;
        for (const radio of evoForm.querySelectorAll('input[name=mutator]')) {
            radio.disabled = radio.value !== 'random' && !caps.llm.configured;
            if (radio.disabled && radio.checked) evoForm.elements.mutator.value = 'random';
        }
        syncProtocol();
        matchPicker.update(caps.strategies);
        evoPicker.update(caps.strategies);
    }
    async function openArtifact(path, kind, packageURL=null) {
        if (!path) return;
        notice();
        const ok = await loadURL(path, kind === 'replay', kind, null, null, kind==='replay'?packageURL:null);
        if (ok === false) notice('产物加载失败。' + $('status').textContent);
    }
    function monitor(job) {
        current = job;
        const panel = $('studio-job-monitor');
        panel.dataset.status = job?.status || '';
        panel.dataset.kind = job?.kind || '';
        $('studio-job-details').hidden = !job;
        $('studio-job-empty').hidden = !!job;
        $('studio-job-status').textContent = statusNames[job?.status] || '暂无任务';
        updateButtons();
        if (!job) return;
        $('studio-job-name').textContent = kindNames[job.kind] + ' / ' + (job.run_id || job.id);
        $('studio-elapsed').textContent = '耗时 ' + Number(job.elapsed_seconds || 0).toFixed(1) + ' 秒';
        const progress = $('studio-progress');
        const total = job.progress?.total_generations || 0;
        const completed = job.progress?.completed_generations || 0;
        progress.hidden = !total && !isActive(job);
        if (total) {
            progress.max = total;
            progress.value = completed;
        } else progress.removeAttribute('value');
        $('studio-progress-label').textContent = total ? completed + ' / ' + total + ' 代' : '';
        const log = $('studio-logs');
        const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 4;
        const output = (job.logs || []).join('\n') || job.error || '等待任务输出…';
        if (log.textContent !== output) {
            log.textContent = output;
            if (atBottom) log.scrollTop = log.scrollHeight;
        }
        const ranking = $('studio-ranking');
        ranking.hidden = !job.ranking?.length;
        ranking.replaceChildren(...(job.ranking || []).map(entry => {
            const item = document.createElement('li');
            item.textContent = '#' + entry.rank + ' ' + entry.strategy_id + '（' + entry.score + ' 分）';
            return item;
        }));
        $('cancel-job').hidden = !isActive(job);
        $('studio-watch').hidden = job.status !== 'succeeded' || !job.artifacts?.replay_url;
        $('studio-analyze').hidden = job.status !== 'succeeded' || !job.artifacts?.stats_url;
    }
    function mayPoll() { return visible && !document.hidden && !pending; }
    function schedule(delay = 400) {
        clearTimeout(timer);
        if (mayPoll() && isActive(current)) timer = setTimeout(poll, delay);
    }
    function watchCompleted(job) {
        if (!mayPoll() || !job || job.id !== autoWatch || isActive(job)) return;
        autoWatch = null;
        if (job.status === 'succeeded') openArtifact(job.artifacts?.replay_url, 'replay', job.artifacts?.package_url);
    }
    async function refresh() {
        if (pending) return;
        clearTimeout(timer);
        const turn = ++version;
        try {
            const [data, records] = await Promise.all([request('capabilities'), request('jobs')]);
            if (turn !== version) return;
            jobs = records.jobs;
            recent = records.recent_runs;
            const job = jobs.find(isActive) || jobs[0];
            const detail = job && await request('jobs/' + encodeURIComponent(job.id));
            if (turn !== version) return;
            environment(data);
            monitor(detail || null);
            historyList(jobs, recent, openArtifact);
            notice();
            schedule();
            watchCompleted(current);
        } catch (error) {
            if (turn !== version) return;
            notice('刷新失败：' + error.message);
            schedule(1500);
        }
    }
    async function poll() {
        if (!mayPoll() || !isActive(current)) return;
        const turn = version;
        try {
            const detail = await request('jobs/' + encodeURIComponent(current.id));
            if (turn !== version || !mayPoll()) return;
            monitor(detail);
            notice();
            if (isActive(detail)) schedule();
            else await refresh();
        } catch (error) {
            if (turn !== version) return;
            notice('读取进度失败：' + error.message);
            schedule(1500);
        }
    }
    function setVisible(next) {
        if (visible === next) return;
        visible = next;
        if (visible && !document.hidden) refresh();
        else clearTimeout(timer);
    }

    function build(form) {
        const fields = form.elements;
        const max_ticks = fields.max_ticks.valueAsNumber;
        const preset=PRESETS[fields.tactics.value]??{};
        if (form === matchForm) {
            const dimensions = fields.map_preset.value === 'custom' ?
                [fields.map_width.valueAsNumber, fields.map_height.valueAsNumber] :
                fields.map_preset.value.split('x').map(Number);
            return withSeed({strategies: matchPicker.selected(), rules_params: {
                ...preset, map_width: dimensions[0], map_height: dimensions[1], max_ticks
            }}, 'seed', fields.seed.value);
        }
        const payload = {mutator: fields.mutator.value, strategies: evoPicker.selected(),
            generations: fields.generations.valueAsNumber, seeds_per_generation: fields.seeds_per_generation.valueAsNumber,
            bench_seeds: fields.bench_seeds.valueAsNumber, elite_count: fields.elite_count.valueAsNumber, rules_params: {...preset,max_ticks}};
        if (fields.population_size.value) payload.population_size=fields.population_size.valueAsNumber;
        for (const key of ['schedule_mode','strategy_version'])
            if (fields[key].value) payload[key]=fields[key].value;
        if (fields.crossover_rate.value !== '') payload.crossover_rate = fields.crossover_rate.valueAsNumber;
        Object.assign(payload,{map_elites:fields.map_elites.checked,enable_ratings:fields.enable_ratings.checked});
        if (payload.mutator !== "random") payload.llm_protocol = fields.llm_protocol.value;
        if (fields.run_id.value) payload.run_id = fields.run_id.value;
        return withSeed(payload, 'evolution_seed', fields.evolution_seed.value);
    }
    async function mutate(path, body, auto = false) {
        pending = true;
        ++version;
        clearTimeout(timer);
        notice();
        updateButtons();
        let failed = '';
        try {
            const job = await request(path, body);
            autoWatch = auto ? job.id : null;
            monitor(job);
        } catch (error) {
            failed = error.message;
        } finally {
            pending = false;
            updateButtons();
        }
        await refresh();
        if (failed) notice(failed);
    }
    for (const form of [matchForm, evoForm]) {
        const fields=form.elements;
        fields.tactics.add(new Option("自定义配置",""));
        for(const name of Object.keys(PRESETS)) fields.tactics.add(new Option(name,name));
        fields.tactics.onchange=()=>{
            const rules={...DEFAULT_RULES_PARAMS,...PRESETS[fields.tactics.value]};
            fields.max_ticks.value=rules.max_ticks;
            if(form===matchForm) {
                fields.map_preset.value=rules.map_width===32?'32x32':'custom';
                fields.map_preset.onchange();
                fields.map_width.value=rules.map_width;fields.map_height.value=rules.map_height;
            }
        };
        form.onsubmit = event => {
            event.preventDefault();
            if (pending || isActive(current)) return;
            try {
                const match = form === matchForm;
                mutate(match ? 'matches' : 'evolutions', build(form), match && form.elements.auto_watch.checked);
            } catch (error) { notice(error.message); }
        };
    }
    matchForm.elements.map_preset.onchange = () => {
        for (const field of [matchForm.elements.map_width, matchForm.elements.map_height]) {
            field.disabled = matchForm.elements.map_preset.value !== 'custom';
            field.closest('label').hidden = field.disabled;
        }
    };
    $('random-match-seed').onclick = () => {
        matchForm.elements.seed.value = crypto.getRandomValues(new BigUint64Array(1))[0].toString();
    };
    $('studio-refresh').onclick = refresh;
    $('cancel-job').onclick = () => {
        if (!pending && isActive(current)) mutate('jobs/' + encodeURIComponent(current.id) + '/cancel', '{}');
    };
    $('studio-watch').onclick = () => openArtifact(current?.artifacts?.replay_url, 'replay', current?.artifacts?.package_url);
    $('studio-analyze').onclick = () => openArtifact(current?.artifacts?.stats_url, 'stats');
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) clearTimeout(timer);
        else if (visible) refresh();
    });
    // Even when landing on Replay, populate the connected console once.
    if (new URLSearchParams(location.search).get('mode') !== 'studio') refresh();
    return {online, setVisible};
}
