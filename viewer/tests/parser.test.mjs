import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { parseReplay } from '../src/parser.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const schema = JSON.parse(read('../../contracts/replay_frame.schema.json'));
const sample = read('../../contracts/examples/sample_replay.jsonl');
const records = () => sample.trim().split('\n').map((line) => JSON.parse(line));
const encode = (rows) => rows.map((record) => JSON.stringify(record)).join('\n');
const load = (text) => parseReplay(text, schema);

test('契约示例可逐 Tick 查询，支持 BOM、CRLF 和无末尾换行', () => {
  const replay = load('\uFEFF' + sample.trimEnd().replace(/\r?\n/g, '\r\n'));
  assert.equal(replay.seedText, '42');
  assert.equal(replay.frames.length, 1);
  assert.equal(replay.summary.total_ticks, 1);
  assert.deepEqual(replay.stats[0][0],
    { alive: 1, energy: 71, kills: 0, deaths: 0, births: 0, broadcasts: 1 });
  assert.deepEqual(replay.lives.get(2),
    { faction: 1, bornTick: 0, deathTick: null, deathType: null });
});

test('乱序流派按索引读取；同名次和并列胜者可读取', () => {
  const rows = records();
  rows[0].factions.reverse();
  rows[2].rankings[1].rank = 1;
  rows[2].winner_faction = null;
  assert.equal(load(encode(rows)).header.factions[0].faction_index, 0);
});

test('逐帧保留累计计数，关联子代、饥饿、击杀及首帧阵亡者', () => {
  const [header, first, summary] = records();
  first.events.push({type: 'STARVE', unit_id: 4, faction: 0, x: 1, y: 2});
  const child = {...first.units[0], id: 3, x: 9, action: 'IDLE', matched_rule_id: '__newborn__'};
  const second = {...first, tick: 1, units: [...first.units, child], events: [
    {type: 'REPRODUCE', parent_id: 1, child_id: 3, faction: 0, x: 9, y: 8}
  ]};
  const third = {...second, tick: 2, units: [child], events: [
    {type: 'ATTACK', attacker_id: 1, attacker_faction: 0, target_id: 2, target_faction: 1, damage: 10, x: 20, y: 20},
    {type: 'KILL', killer_id: 1, killer_faction: 0, victim_id: 2, victim_faction: 1, bounty: 2, corpse_drop: 3, x: 20, y: 20},
    {type: 'STARVE', unit_id: 1, faction: 0, x: 8, y: 8}
  ]};
  summary.total_ticks = 3;
  const { stats, lives, eventIndex } = load(encode([header, first, second, third, summary]));
  assert.deepEqual(eventIndex.ticksByType, {
    ALL:[0,1,2], KILL:[2], ATTACK:[2], BROADCAST:[0], REPRODUCE:[1], STARVE:[0,2],
  });
  assert.deepEqual(eventIndex.frameSummaries.map(frame => frame.severity), ['BROADCAST','REPRODUCE','KILL']);
  assert.deepEqual(stats.map((row) => row[0]), [
    {alive:1,energy:71,kills:0,deaths:1,births:0,broadcasts:1},
    {alive:2,energy:142,kills:0,deaths:1,births:1,broadcasts:1},
    {alive:1,energy:71,kills:1,deaths:2,births:1,broadcasts:1},
  ]);
  assert.equal(stats[2][1].deaths, 1);
  assert.equal(lives.get(1).deathType, 'STARVE');
  assert.deepEqual(lives.get(2), {faction:1,bornTick:0,deathTick:2,deathType:'KILL'});
  assert.equal(lives.get(3).bornTick, 1);
  assert.deepEqual(lives.get(4), {faction:0,bornTick:0,deathTick:0,deathType:'STARVE'});
});

test('uint64 种子保留低位，校验范围与首末行一致性', () => {
  const rows = records();
  rows[0].engine_version = 'test text {"seed":777}';
  rows[0].factions[0].strategy_name = 'seed';
  rows[2].rankings[0].rule_hit_counts.seed = 888;
  const raw = encode(rows).replaceAll('"seed":42', '"s\\u0065ed":18446744073709551615');
  assert.equal(load(raw).seedText, '18446744073709551615');
  assert.throws(() => load(raw.replace('18446744073709551615', '18446744073709551616')), /seed/);
  assert.throws(() => load(raw.replace('18446744073709551615', '18446744073709551614')), /seed/);
  assert.equal(load(raw.replaceAll('18446744073709551615', '4.200e1')).seedText, '42');
  assert.throws(() => load(raw.replaceAll('18446744073709551615', '18446744073709551614.9')), /seed/);
});

for (const [name, change, error] of [
  ['缺失首行', (r) => r.shift(), /header/],
  ['缺失末行', (r) => r.pop(), /summary/],
  ['缺失帧', (r) => r.splice(1, 1), /frame/],
  ['Tick 跳号', (r) => r[1].tick = 2, /[Tt]ick/],
  ['帧数不符', (r) => r[2].total_ticks = 2, /total_ticks/],
  ['未知动作', (r) => r[1].units[0].action = 'WARP', /action/],
  ['缺失契约字段', (r) => delete r[0].rules_params.signal_radius, /signal_radius/],
  ['多余属性', (r) => r[1].events[0].foo = 123, /foo/],
  ['颜色格式', (r) => r[0].factions[0].color_hint = 'red', /color_hint/],
  ['热区长度', (r) => r[2].rankings[0].death_heatmap_buckets.pop(), /death_heatmap_buckets/],
  ['动态键值类型', (r) => r[2].rankings[0].rule_hit_counts.seed = {}, /rule_hit_counts/],
  ['单元格越界', (r) => r[1].units[0].x = 32, /units/],
  ['流派越界', (r) => r[1].events[0].faction = 4, /faction/],
  ['资源坐标越界', (r) => r[1].resources[0][1] = 32, /resources/],
  ['矿脉坐标越界', (r) => r[0].initial_regen_tiles[0][1] = 32, /initial_regen_tiles/],
  ['未知单位引用', (r) => r[1].events[0].emitter_id = 999, /emitter_id/],
  ['胜者流派越界', (r) => r[2].winner_faction = 2, /winner_faction/],
]) {
  test('报告错误位置：' + name, () => {
    const rows = records();
    change(rows);
    assert.throws(() => load(encode(rows)), error);
  });
}

test('损坏或空白的中间行返回真实行号', () => {
  const rows = sample.trim().split('\n');
  for (const broken of ['{', '   ', 'null']) {
    assert.throws(() => load([rows[0], broken, rows[2]].join('\n')), /第 2 行/);
  }
});

test('整数校验覆盖被浮点解析舍入的小数和极小指数', () => {
  assert.throws(() => load(sample.replace('"energy":71', '"energy":71.00000000000000001')), /整数/);
  assert.throws(() => load(sample.replace('"tick":0', '"tick":1e-400')), /整数/);
  assert.equal(load(sample.replace('"energy":71', '"energy":7.10e1')).stats[0][0].energy, 71);
});

test('支持六流派的 128 × 16 非方形地图及边界坐标', () => {
  const rows = records();
  const [header, frame, summary] = rows;
  header.rules_params.map_width = 128;
  header.rules_params.map_height = 16;
  for (let index = 2; index < 6; index++) {
    const strategy_id = 'test_' + index;
    header.factions.push({...header.factions[0], faction_index: index, strategy_id});
    summary.rankings.push({...summary.rankings[0], faction_index: index, strategy_id, rank: index + 1});
  }
  Object.assign(frame.units[1], {x: 127, y: 15, faction: 5});
  const replay = load(encode(rows));
  assert.equal(replay.stats[0].length, 6);
  assert.equal(replay.stats[0][5].energy, 57);
});

const engine = new URL('../../engine/build/reproducibility/replay-1.jsonl', import.meta.url);
test('引擎回放各流派末帧的六项统计与 summary 完全相符', {skip: !existsSync(engine)}, () => {
  const replay = load(readFileSync(engine, 'utf8'));
  assert.equal(replay.frames.length, replay.summary.total_ticks);
  for (const team of replay.summary.rankings) {
    assert.deepEqual(replay.stats.at(-1)[team.faction_index], {
      alive: team.alive_units, energy: team.total_alive_energy, kills: team.kills,
      deaths: team.deaths, births: team.births, broadcasts: team.broadcasts_sent,
    });
  }
});

test('预索引按类型去重并保留最高严重程度，依据实际排名检测领跑更替与淘汰', () => {
  const [header, first, summary] = records();
  const [miner, raider] = first.units;
  const attack = {type: 'ATTACK', attacker_id: miner.id, attacker_faction: 0,
    target_id: raider.id, target_faction: 1, x: raider.x, y: raider.y, damage: 28};
  const kill = {type: 'KILL', killer_id: raider.id, killer_faction: 1, victim_id: miner.id,
    victim_faction: 0, x: miner.x, y: miner.y, bounty: 20, corpse_drop: 28};
  first.events.push(attack, {...attack, attacker_id:raider.id, attacker_faction:1,
    target_id:miner.id, target_faction:0, x:miner.x, y:miner.y});
  const stronger = {...raider, energy: miner.energy + 1};
  const second = {...first, tick: 1, units: [miner, stronger], events: []};
  const tied = {...raider, energy: miner.energy};
  const third = {...second, tick: 2, units: [miner, tied]};
  const fourth = {...third, tick: 3, units: [tied], signals: [], events: [attack, kill]};
  const fifth = {...fourth, tick: 4, events: []};
  summary.total_ticks = 5;
  const {ticksByType, milestones, frameSummaries} = load(encode([header, first, second, third, fourth, fifth, summary])).eventIndex;
  assert.deepEqual(ticksByType, {ALL:[0,3], KILL:[3], ATTACK:[0,3], BROADCAST:[0], REPRODUCE:[], STARVE:[]});
  assert.deepEqual(frameSummaries, [
    {count:3, severity:'ATTACK', types:['ATTACK','BROADCAST']},
    {count:0, severity:null, types:[]}, {count:0, severity:null, types:[]},
    {count:2, severity:'KILL', types:['KILL','ATTACK']}, {count:0, severity:null, types:[]},
  ]);
  assert.deepEqual([...milestones.keys()], [1,2,3]);
  assert.deepEqual(milestones.get(1).map(m => [m.kind,m.faction]), [['LEAD_CHANGE',1]]);
  assert.deepEqual(milestones.get(2).map(m => [m.kind,m.faction]), [['LEAD_CHANGE',0]]);
  assert.deepEqual(milestones.get(3).map(m => [m.kind,m.faction,m.x,m.y]), [
    ['FIRST_BLOOD',1,miner.x,miner.y], ['ELIMINATION',0,miner.x,miner.y],
    ['LEAD_CHANGE',1,raider.x,raider.y],
  ]);
  const [blood,,lead] = milestones.get(3);
  for (const name of header.factions.map(f => f.strategy_name)) {
    assert.ok(blood.detail.includes(name));
    assert.ok(lead.detail.includes(name));
  }
  assert.ok(blood.detail.includes('#1') && blood.detail.includes('#2'));
});

test('首次击杀与淘汰可发生在结算后的首帧，后续击杀不重复记为首杀', () => {
  const [header, first, summary] = records();
  const [miner, raider] = first.units;
  const killed = {type:'KILL', killer_faction:0, killer_id:miner.id, victim_faction:1,
    victim_id:raider.id, x:raider.x, y:raider.y, bounty:20, corpse_drop:10};
  header.factions.push({...header.factions[0], faction_index:2, strategy_id:'third', strategy_name:'第三流派'});
  summary.rankings.push({...summary.rankings[0], faction_index:2, strategy_id:'third', rank:3});
  first.units = [miner, {...miner, faction:2, id:3, x:4}];
  first.events.push(killed);
  const second = {...first, tick:1, units:[miner], events:[
    {...killed, victim_faction:2, victim_id:3, x:4, y:miner.y},
  ]};
  summary.total_ticks = 2;
  const {milestones, ticksByType} = load(encode([header, first, second, summary])).eventIndex;
  assert.deepEqual(milestones.get(0).map(m => m.kind), ['FIRST_BLOOD','ELIMINATION']);
  assert.deepEqual(milestones.get(1).map(m => [m.kind,m.faction]), [['ELIMINATION',2]]);
  assert.deepEqual(ticksByType.KILL, [0,1]);
});
