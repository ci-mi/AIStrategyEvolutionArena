const metrics = [
  ['alive', '存活', '当前存活单位数'], ['energy', '能量', '当前存活单位的总能量'],
  ['kills', '击杀', '累计击杀'], ['deaths', '死亡', '累计死亡'],
  ['births', '繁殖', '累计繁殖'], ['broadcasts', '广播', '累计广播'],
];
const actions = { IDLE: '待机', HARVEST: '采集', MOVE: '移动', ATTACK: '攻击', REPRODUCE: '繁殖', BROADCAST: '广播' };
const eventNames = { ATTACK: '攻击', KILL: '击杀', STARVE: '饥饿', BROADCAST: '广播', REPRODUCE: '繁殖' };
const signalNames = { RICH_ORE: '富矿', HELP: '求援', RALLY: '集结', DANGER: '危险' };
const specialRules = new Map([
  ['__newborn__', '本 Tick 新生，下 Tick 起参与决策'],
  ['__fallback_idle__', '无满足条件的可行规则，回退待机'],
]);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function setText(node, value) {
  const text = String(value);
  if (node.textContent !== text) node.textContent = text;
}

function factionName(faction, withId = true) {
  const identity = el('span', 'vp-identity');
  const dot = el('span', 'vp-dot');
  dot.style.backgroundColor = faction.color_hint;
  const labels = el('span', 'vp-labels');
  const name = el('strong', 'vp-name', faction.strategy_name);
  name.title = faction.strategy_name;
  labels.append(name);
  if (withId) {
    const id = el('span', 'vp-id', faction.strategy_id);
    id.title = faction.strategy_id;
    labels.append(id);
  }
  identity.append(dot, labels);
  return identity;
}

function tableHead(table, labels) {
  const row = table.createTHead().insertRow();
  for (const [label, title] of labels) {
    const cell = el('th', '', label);
    cell.scope = 'col';
    if (title) cell.title = title;
    row.append(cell);
  }
}

function makeStandings(header, host) {
  const table = el('table', 'vp-table vp-standings');
  table.setAttribute('aria-label', '实时流派排行，按存活数、总能量降序排列');
  tableHead(table, [['流派', '按存活数、总能量降序排列'], ...metrics.map(([, label, title]) => [label, title])]);
  const body = table.createTBody();
  const entries = header.factions.map(faction => {
    const row = body.insertRow();
    const rank = el('span', 'vp-rank');
    const identity = el('div', 'vp-standing-name');
    identity.append(rank, factionName(faction));
    row.insertCell().append(identity);
    const cells = metrics.map(() => row.insertCell());
    return { faction, row, rank, cells };
  });
  host.replaceChildren(table);
  return stats => {
    const ordered = [...entries].sort((a, b) => {
      const i = a.faction.faction_index, j = b.faction.faction_index;
      return stats[j].alive - stats[i].alive || stats[j].energy - stats[i].energy || i - j;
    });
    ordered.forEach(({ faction, row, rank, cells }, i) => {
      if (body.rows[i] !== row) body.insertBefore(row, body.rows[i] || null);
      setText(rank, String(i + 1).padStart(2, '0'));
      const values = stats[faction.faction_index];
      metrics.forEach(([key], j) => setText(cells[j], values[key]));
    });
  };
}

function inspectorField(grid, label) {
  const group = el('div', 'vp-field');
  const value = el('dd');
  group.append(el('dt', '', label), value);
  grid.append(group);
  return value;
}

function makeInspector(host) {
  let currentId;
  let identity, status, live, position, energy, fill, resource, action, rule, note;
  const empty = el('div', 'vp-empty-inspector');
  const reticle = el('span', 'vp-reticle');
  reticle.setAttribute('aria-hidden', 'true');
  empty.append(reticle, el('span', '', '点击战场单位或事件中的编号查看详情'));
  host.replaceChildren(empty);

  return (replay, frame, id) => {
    if (id == null || !replay.lives.has(id)) {
      if (host.firstChild !== empty) host.replaceChildren(empty);
      currentId = undefined;
      return;
    }
    const life = replay.lives.get(id);
    if (id !== currentId) {
      currentId = id;
      const heading = el('div', 'vp-unit-head');
      identity = factionName(replay.header.factions[life.faction], false);
      heading.append(el('strong', 'vp-unit-id', '#' + id), identity);
      status = el('p', 'vp-unit-status');
      live = el('div', 'vp-unit-live');
      const grid = el('dl', 'vp-fields');
      position = inspectorField(grid, '坐标');
      energy = inspectorField(grid, '能量');
      resource = inspectorField(grid, '格内资源');
      action = inspectorField(grid, '本 Tick 动作');
      const track = el('div', 'vp-energy-track');
      fill = el('i');
      fill.style.backgroundColor = replay.header.factions[life.faction].color_hint;
      track.append(fill);
      energy.after(track);
      const ruleBox = el('div', 'vp-rule-box');
      rule = el('code', 'vp-matched-rule');
      note = el('p', 'vp-rule-note');
      ruleBox.append(el('span', 'vp-rule-label', '命中规则'), rule, note);
      live.append(grid, ruleBox);
      host.replaceChildren(heading, status, live);
    }
    const unit = frame.units.find(unit => unit.id === id);
    live.hidden = !unit;
    status.hidden = Boolean(unit);
    if (!unit) {
      if (frame.tick < life.bornTick) setText(status, '尚未出生（出生 Tick ' + life.bornTick + '）');
      else if (life.deathTick != null && frame.tick >= life.deathTick)
        setText(status, '已于 Tick ' + life.deathTick + (life.deathType === 'STARVE' ? ' 饥饿死亡' : ' 阵亡'));
      else setText(status, '当前帧没有此单位的快照');
      return;
    }
    setText(position, '(' + unit.x + ', ' + unit.y + ')');
    const maxEnergy = replay.header.rules_params.max_energy;
    setText(energy, unit.energy + ' / ' + maxEnergy);
    fill.style.width = (Math.min(1, unit.energy / maxEnergy) * 100) + '%';
    const tile = frame.resources.find(([x, y]) => x === unit.x && y === unit.y);
    setText(resource, tile ? tile[2] : 0);
    setText(action, actions[unit.action]);
    action.title = unit.action;
    setText(rule, unit.matched_rule_id);
    const description = specialRules.get(unit.matched_rule_id);
    note.hidden = !description;
    setText(note, description || '');
  };
}

function unitButton(id) {
  const button = el('button', 'vp-unit-button', '#' + id);
  button.type = 'button';
  button.dataset.unitId = String(id);
  button.setAttribute('aria-label', '查看单位 #' + id);
  return button;
}

function eventRow(event) {
  const row = el('li', 'vp-event');
  const type = el('span', 'vp-event-type', eventNames[event.type]);
  type.dataset.type = event.type;
  const details = el('span', 'vp-event-detail');
  switch (event.type) {
    case 'ATTACK':
      details.append(unitButton(event.attacker_id), ' 攻击 ', unitButton(event.target_id), '，造成 ' + event.damage + ' 点伤害');
      break;
    case 'KILL':
      details.append(unitButton(event.killer_id), ' 击杀 ', unitButton(event.victim_id), '，赏金 ' + event.bounty + '，掉落 ' + event.corpse_drop);
      break;
    case 'STARVE':
      details.append(unitButton(event.unit_id), ' 能量耗尽');
      break;
    case 'REPRODUCE':
      details.append(unitButton(event.parent_id), ' 繁殖出 ', unitButton(event.child_id));
      break;
    case 'BROADCAST':
      details.append(unitButton(event.emitter_id), ' 发出' + signalNames[event.signal_type] + '信号 #' + event.signal_id);
      break;
  }
  row.append(type, details, el('span', 'vp-event-coords', '(' + event.x + ', ' + event.y + ')'));
  return row;
}

function renderEvents(host, events) {
  if (!events.length) {
    if (!host.querySelector('.vp-no-events')) host.replaceChildren(el('p', 'vp-no-events', '当前 Tick 无事件'));
    return;
  }
  const list = el('ol', 'vp-event-list');
  let rendered = 0;
  const more = el('button', 'vp-more-events');
  more.type = 'button';
  function appendBatch() {
    const end = Math.min(events.length, rendered + 20);
    const fragment = document.createDocumentFragment();
    while (rendered < end) fragment.append(eventRow(events[rendered++]));
    list.append(fragment);
    more.hidden = rendered === events.length;
    if (!more.hidden) setText(more, '继续查看（剩余 ' + (events.length - rendered) + ' 条）');
  }
  more.addEventListener('click', appendBatch);
  appendBatch();
  host.replaceChildren(list, more);
  host.scrollTop = 0;
}

function ruleHits(counts) {
  const section = el('div', 'vp-rule-hits');
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  section.append(el('h4', '', sorted.length > 5 ? '高频规则（前 5）' : '规则命中'));
  if (!sorted.length || sorted[0][1] === 0) {
    section.append(el('span', 'vp-id', '无规则命中'));
    return section;
  }
  for (const [name, count] of sorted.slice(0, 5)) {
    const item = el('div', 'vp-rule-item');
    const label = el('code', '', name);
    label.title = name;
    const bar = el('span', 'vp-rule-bar');
    const fill = el('i');
    fill.style.width = (count / sorted[0][1] * 100) + '%';
    bar.append(fill);
    item.append(label, el('span', 'vp-rule-count', count), bar);
    section.append(item);
  }
  return section;
}

function deathHeatmap(buckets, maximum) {
  const section = el('div', 'vp-heatmap');
  section.append(el('h4', '', '死亡热区'));
  const grid = el('div', 'vp-heat-grid');
  grid.setAttribute('role', 'img');
  grid.setAttribute('aria-label', '4 × 4 死亡热区，按行计数：' + buckets.join('，'));
  buckets.forEach((count, i) => {
    const cell = el('span', '', count);
    cell.title = '第 ' + (Math.floor(i / 4) + 1) + ' 行第 ' + (i % 4 + 1) + ' 列，死亡 ' + count;
    const strength = maximum ? count / maximum : 0;
    if (count > 0) {
      cell.style.backgroundColor = 'rgba(244, 191, 103, ' + (0.17 + 0.77 * strength) + ')';
      if (strength > 0.35) cell.style.color = '#111a19';
    }
    grid.append(cell);
  });
  section.append(grid);
  return section;
}

function renderInsights(host, replay) {
  const rankings = [...replay.summary.rankings].sort((a, b) => a.rank - b.rank);
  const title = el('h3', 'vp-insight-title', '终局排名');
  const table = el('table', 'vp-table vp-final-table');
  tableHead(table, [['流派 / 名次'], ['总分'], ['总采集量'], ['平均寿命', '单位为 Tick']]);
  const body = table.createTBody();
  const fragment = document.createDocumentFragment();
  fragment.append(title, table);
  const maxDeaths = Math.max(...rankings.flatMap(entry => entry.death_heatmap_buckets));
  for (const entry of rankings) {
    const faction = replay.header.factions[entry.faction_index];
    const row = body.insertRow();
    const label = el('div', 'vp-standing-name');
    label.append(el('span', 'vp-rank', String(entry.rank).padStart(2, '0')), factionName(faction, false));
    row.insertCell().append(label);
    row.insertCell().textContent = entry.score;
    row.insertCell().textContent = entry.total_harvested;
    row.insertCell().textContent = (entry.avg_lifespan_ticks_x100 / 100).toFixed(2);
    const section = el('section', 'vp-faction-insight');
    section.style.setProperty('--vp-faction', faction.color_hint);
    const name = el('h3');
    name.append(factionName(faction));
    const details = el('div', 'vp-insight-details');
    details.append(ruleHits(entry.rule_hit_counts), deathHeatmap(entry.death_heatmap_buckets, maxDeaths));
    section.append(name, details);
    fragment.append(section);
  }
  host.replaceChildren(fragment);
}

let cache;

export function renderPanels(replay, tick, selectedId, tab) {
  if (!replay) return;
  if (cache?.replay !== replay) {
    cache = {
      replay, standings: makeStandings(replay.header, document.getElementById('standings')),
      inspector: makeInspector(document.getElementById('inspector')),
      events: document.getElementById('events'), insights: document.getElementById('insights'),
      eventTick: -1, liveTick: -1, inspectorTick: -1, selectedId: undefined, insightsReady: false,
    };
    cache.insights.replaceChildren();
  }
  const frame = replay.frames[tick];
  if (tick !== cache.eventTick) {
    renderEvents(cache.events, frame.events);
    cache.eventTick = tick;
  }
  if (tab === 'insights') {
    if (!cache.insightsReady) {
      renderInsights(cache.insights, replay);
      cache.insightsReady = true;
    }
    return;
  }
  if (tick !== cache.liveTick) {
    cache.standings(replay.stats[tick]);
    cache.liveTick = tick;
  }
  if (selectedId !== cache.selectedId || tick !== cache.inspectorTick) {
    cache.inspector(replay, frame, selectedId);
    cache.selectedId = selectedId;
    cache.inspectorTick = tick;
  }
}
