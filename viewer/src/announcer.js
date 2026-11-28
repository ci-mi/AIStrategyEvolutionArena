import {createFactionBadge, getFactionStyle} from './factions.js';

export const eventNames = {ATTACK:'攻击', KILL:'击杀', STARVE:'饥饿', BROADCAST:'广播', REPRODUCE:'繁殖'};
export const signalNames = {RICH_ORE:'富矿', HELP:'求援', RALLY:'集结', DANGER:'危险'};
const reportOrder = ['KILL', 'BROADCAST', 'ATTACK', 'REPRODUCE', 'STARVE'];

function eventReport(event) {
  let unitId, faction, detail;
  switch (event.type) {
    case 'KILL':
      unitId = event.killer_id;
      faction = event.killer_faction;
      detail = '击杀 #' + event.victim_id + ' / 赏金 +' + event.bounty;
      break;
    case 'ATTACK':
      unitId = event.attacker_id;
      faction = event.attacker_faction;
      detail = '命中 #' + event.target_id + ' / 伤害 ' + event.damage;
      break;
    case 'REPRODUCE':
      unitId = event.parent_id;
      faction = event.faction;
      detail = '新生 #' + event.child_id;
      break;
    case 'STARVE':
      unitId = event.unit_id;
      faction = event.faction;
      detail = '能量耗尽';
      break;
    case 'BROADCAST':
      unitId = event.emitter_id;
      faction = event.faction;
      detail = signalNames[event.signal_type] + '信号';
      break;
  }
  return {title:eventNames[event.type], type:event.type, faction, unitId, detail, x:event.x, y:event.y, source:event};
}

function milestoneReport(milestone, frame, factions) {
  const {kind, title, faction, x, y} = milestone;
  let unitId, source;
  let detail = milestone.detail.slice(factions[faction].strategy_name.length).trimStart();
  if (kind === 'FIRST_BLOOD') {
    source = frame.events.find(e => e.type === 'KILL');
    unitId = source.killer_id;
    detail = '击杀 ' + factions[source.victim_faction].strategy_name + ' #' + source.victim_id + ' / 赏金 +' + source.bounty;
  } else if (kind === 'ELIMINATION') {
    source = frame.events.findLast(e => e.x === x && e.y === y &&
      (e.type === 'KILL' && e.victim_faction === faction || e.type === 'STARVE' && e.faction === faction));
    unitId = source.victim_id ?? source.unit_id;
    detail = source.type === 'KILL' ? '最后单位阵亡' : '最后单位饥饿死亡';
  } else {
    unitId = frame.units.find(u => u.faction === faction && u.x === x && u.y === y)?.id;
  }
  return {title, type:source?.type ?? kind, faction, unitId, detail, x, y, source};
}

function selectReports(replay, tick) {
  const frame = replay.frames[tick];
  const milestones = replay.eventIndex.milestones.get(tick) ?? [];
  const reports = [], covered = new Set();
  function add(report) {
    reports.push(report);
    if (report.source) covered.add(report.source);
  }
  for (const milestone of milestones) {
    if (milestone.kind === 'LEAD_CHANGE') continue;
    add(milestoneReport(milestone, frame, replay.header.factions));
    if (reports.length === 2) break;
  }
  for (const type of reportOrder) {
    if (reports.length === 2) break;
    for (const event of frame.events) {
      if (event.type === type && !covered.has(event)) add(eventReport(event));
      if (reports.length === 2) break;
    }
  }
  const lead = milestones.find(m => m.kind === 'LEAD_CHANGE');
  if (lead && reports.length < 2) add(milestoneReport(lead, frame, replay.header.factions));
  return {reports, remaining:frame.events.length - covered.size};
}

function label(className, value) {
  const node = document.createElement('span');
  node.className = className;
  node.textContent = value;
  return node;
}

function createCard(report, factions) {
  const {unitId, faction, x, y, type} = report;
  const card = document.createElement(unitId == null ? 'div' : 'button');
  card.className = 'vp-announcement';
  if (unitId != null) {
    card.type = 'button';
    card.dataset.unitId = String(unitId);
  }
  card.dataset.eventType = type;
  if (x != null && y != null) {
    card.dataset.eventX = String(x);
    card.dataset.eventY = String(y);
  }
  card.style.setProperty('--team-ink', getFactionStyle(faction).ink);
  const name = factions[faction].strategy_name;
  card.append(label('vp-report-type', report.title), createFactionBadge(faction),
    label('vp-report-name', name));
  if (unitId != null) card.append(label('vp-report-id', '#' + unitId));
  card.append(label('vp-report-detail', report.detail));
  const coordinate = x == null ? '' : '(' + x + ', ' + y + ')';
  if (coordinate) card.append(label('vp-report-coordinate', coordinate));
  const full = [report.title, name, unitId == null ? '' : '#' + unitId, report.detail, coordinate].filter(Boolean).join(' ');
  card.title = full;
  card.setAttribute('aria-label', full);
  return card;
}

let previousReplay, previousTick, previousEnabled;

export function renderAnnouncements(replay, tick, enabled) {
  if (previousReplay === replay && previousTick === tick && previousEnabled === enabled) return;
  const fadingOut = !enabled && previousEnabled && previousReplay === replay && previousTick === tick;
  previousReplay = replay;
  previousTick = tick;
  previousEnabled = enabled;
  const host = document.getElementById('broadcast-overlay');
  const {reports, remaining} = enabled && replay ? selectReports(replay, tick) : {reports:[], remaining:0};
  host.inert = !enabled;
  host.hidden = !reports.length;
  // Let the disabled layer fade. Seeking clears its old labels immediately.
  if (fadingOut) return;
  const cards = reports.map(report => createCard(report, replay.header.factions));
  if (remaining > 0) cards.push(label('vp-announcement-more', '另有 ' + remaining + ' 条事件'));
  host.replaceChildren(...cards);
}
