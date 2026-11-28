// Compile the keywords used by the bundled replay contract once per schema.
const validators = new WeakMap();
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const fail = (message) => { throw new Error(message); };

export function schemaValidator(schema) {
  if (validators.has(schema)) return validators.get(schema);
  const references = new Map();
  function compile(node) {
    if (node.$ref) {
      if (!references.has(node.$ref)) {
        references.set(node.$ref, compile(schema.$defs[node.$ref.split('/').at(-1)]));
      }
      return references.get(node.$ref);
    }
    if (node.oneOf) {
      // Both unions in this contract have disjoint const tags.
      const tags = new Map();
      let key;
      for (const variant of node.oneOf) {
        const definition = variant.$ref ? schema.$defs[variant.$ref.split('/').at(-1)] : variant;
        key = Object.keys(definition.properties).find((name) => own(definition.properties[name], 'const'));
        tags.set(definition.properties[key].const, compile(variant));
      }
      return (value, path) => {
        const check = tags.get(value?.[key]);
        if (!check) fail(path + '.' + key + ' 类型未知，应为 ' + [...tags.keys()].join(' / '));
        check(value, path);
      };
    }
    if (own(node, 'const')) return (v, p, raw) => {
      if (v !== node.const) fail(p + ' 应为 ' + node.const);
    };
    if (Array.isArray(node.type) && node.type.includes('null')) {
      const check = compile({...node, type: node.type.find(type => type !== 'null')});
      return (v, path, raw) => { if (v !== null) check(v, path, raw); };
    }
    if (node.type === 'object') {
      const properties = new Map(Object.entries(node.properties ?? {}).map(([k, n]) => [k, compile(n)]));
      const required = new Set(node.required ?? []);
      const extra = typeof node.additionalProperties === 'object' ? compile(node.additionalProperties) : null;
      return (v, p, raw) => {
        if (v === null || typeof v !== 'object' || Array.isArray(v)) fail(p + ' 应为对象');
        for (const [key, check] of properties) {
          if (own(v, key)) check(v[key], p + '.' + key, raw?.[key]);
          else if (required.has(key)) fail(p + '.' + key + ' 缺失');
        }
        for (const key of Object.keys(v)) {
          if (properties.has(key)) continue;
          if (extra) extra(v[key], p + '.' + key, raw?.[key]);
          else if (node.additionalProperties === false) fail(p + '.' + key + ' 是未声明字段');
        }
      };
    }
    if (node.type === 'array') {
      const prefix = (node.prefixItems ?? []).map(compile);
      const item = node.items ? compile(node.items) : null;
      return (v, p, raw) => {
        if (!Array.isArray(v)) fail(p + ' 应为数组');
        if (v.length < node.minItems || v.length > node.maxItems) fail(p + ' 数组长度超出契约范围');
        for (let i = 0; i < v.length; i++) {
          const check = prefix[i] ?? item;
          if (check) check(v[i], p + '[' + i + ']', raw?.[i]);
        }
      };
    }
    if (node.type === 'string') {
      const pattern = node.pattern ? new RegExp(node.pattern, 'u') : null;
      return (v, p, raw) => {
        if (typeof v !== 'string' || (node.minLength && !v.length) || (node.maxLength && [...v].length > node.maxLength)) fail(p + ' 应为有效字符串');
        if (pattern && !pattern.test(v)) fail(p + ' 格式错误');
        if (node.enum && !node.enum.includes(v)) fail(p + ' 值未知，应为 ' + node.enum.join(' / '));
      };
    }
    if (node.type === 'boolean') return (v, p, raw) => {
      if (typeof v !== 'boolean') fail(p + ' 应为布尔值');
    };
    if (node.type === 'number') return (v, p, raw) => {
      if (!Number.isFinite(v) || v < node.minimum || v > node.maximum ||
          (raw !== undefined && ((v === node.minimum && compareToBound(raw,node.minimum) < 0) ||
           (v === node.maximum && compareToBound(raw,node.maximum) > 0)))) fail(p + ' 应为范围内的数值');
    };
    if (node.type === 'integer') {
      return (v, p, raw) => {
        if (raw !== undefined) {
          const {negative, digits, zeros} = decimalInteger(raw, p);
          if (node.maximum === Number(0xffffffffffffffffn) &&
              (negative || digits.length + zeros > 20 || BigInt(digits + '0'.repeat(zeros)) > 0xffffffffffffffffn))
            fail(p + ' 超出 uint64 范围');
        }
        if (!Number.isInteger(v) || v < node.minimum || v > node.maximum) fail(p + ' 应为契约范围内的整数');
      };
    }
    fail('回放契约包含不支持的类型 ' + node.type);
  }
  const validate = compile(schema);
  validators.set(schema, validate);
  return validate;
}

// JSON.parse can round a fractional token to an integer (or underflow to 0).
// All numeric fields in the replay schema are integers; check decimal and
// exponent spellings directly when they occur, skipping strings.
const jsonTokens = /"(?:[^"\\]|\\.)*"(?:\s*:)?|[{}\[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
// Stats number bounds are nonnegative integers. Check the exact decimal spelling
// when binary floating-point rounding could put a value on the boundary.
function compareToBound(raw, bound) {
  const [,sign,whole,fraction='',exponent='0'] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return -Math.sign(bound);
  if (sign) return -1;
  if (bound === 0) return 1;
  const target = String(bound);
  const places = digits.length - fraction.length + Number(exponent);
  if (places !== target.length) return Math.sign(places - target.length);
  const integer = digits.slice(0,places).padEnd(places,'0');
  if (integer !== target) return integer < target ? -1 : 1;
  return /[1-9]/.test(digits.slice(places)) ? 1 : 0;
}
function decimalInteger(raw, field) {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!match) fail(field + ' 应为整数');
  const fraction = match[3] ?? '';
  let digits = (match[2] + fraction).replace(/^0+/, '');
  if (!digits) return { negative: false, digits: '0', zeros: 0 };
  const shift = Number(match[4] ?? 0) - fraction.length;
  if (shift < 0) {
    if (digits.length + shift <= 0 || /[1-9]/.test(digits.slice(shift))) fail(field + ' 应为整数');
    digits = digits.slice(0, shift);
  }
  return { negative: Boolean(match[1]), digits, zeros: Math.max(0, shift) };
}

function checkNumberTokens(line) {
  if (!/\d[.eE][+-]?\d/.test(line)) return;
  for (const [token] of line.matchAll(jsonTokens)) {
    if (/^[-\d]/.test(token) && /[.eE]/.test(token)) decimalInteger(token, token);
  }
}

// Read the original top-level seed even on Node 18, which has no JSON.parse
// reviver context. Nested rule names and escaped JSON strings cannot match it.
function exactSeed(line) {
  let depth = 0;
  let seedNext = false;
  let raw;
  for (const [token] of line.matchAll(jsonTokens)) {
    if (seedNext) raw = token;
    seedNext = depth === 1 && token.endsWith(':') && JSON.parse(token.slice(0, -1)) === 'seed';
    if (token === '{' || token === '[') depth++;
    else if (token === '}' || token === ']') depth--;
  }
  const { negative, digits, zeros } = decimalInteger(raw, 'seed');
  if (negative || digits.length + zeros > 20) fail('seed 超出 uint64 范围');
  const seed = digits + '0'.repeat(zeros);
  if (BigInt(seed) > 0xffffffffffffffffn) fail('seed 超出 uint64 范围');
  return seed;
}

function checkPosition(header, x, y, path) {
  if (x >= header.rules_params.map_width || y >= header.rules_params.map_height) fail(path + ' 坐标超出地图');
}
function checkFaction(header, faction, path) {
  if (faction >= header.factions.length) fail(path + ' 引用未知流派 ' + faction);
}

function recordFrame(header, frame, previous, totals, lives) {
  const { tick } = frame;
  const { map_width, max_cell_resource, max_energy, max_ticks } = header.rules_params;
  if (tick >= max_ticks) fail('tick 超出 max_ticks');
  const current = totals.map((row) => ({ ...row, alive: 0, energy: 0 }));
  const survivors = new Set();
  const occupied = new Set();
  const childIds = new Set(frame.events.filter((e) => e.type === 'REPRODUCE').map((e) => e.child_id));
  for (const u of frame.units) {
    checkFaction(header, u.faction, 'units.faction');
    checkPosition(header, u.x, u.y, 'units');
    if (u.energy > max_energy) fail('units.energy 超出 max_energy');
    if (survivors.has(u.id)) fail('units.id 重复 ' + u.id);
    survivors.add(u.id);
    const tile = u.y * map_width + u.x;
    if (occupied.has(tile)) fail('units 存在重叠坐标');
    occupied.add(tile);
    const life = lives.get(u.id);
    if (!life) {
      if (tick > 0 && !childIds.has(u.id)) fail('units.id ' + u.id + ' 缺少出生事件');
      lives.set(u.id, { faction: u.faction, bornTick: tick, deathTick: null, deathType: null });
    } else if (life.faction !== u.faction || life.deathTick !== null || childIds.has(u.id)) {
      fail('units.id ' + u.id + ' 与此前生命周期冲突');
    }
    current[u.faction].alive++;
    current[u.faction].energy += u.energy;
  }
  const resourceTiles = new Set();
  for (const [x, y, amount] of frame.resources) {
    checkPosition(header, x, y, 'resources');
    if (amount > max_cell_resource) fail('resources 资源量超出 max_cell_resource');
    const tile = y * map_width + x;
    if (resourceTiles.has(tile)) fail('resources 存在重复坐标');
    resourceTiles.add(tile);
  }
  // Tick 0 is a post-settlement snapshot. Initial victims may only appear in events.
  for (const event of frame.events) {
    const killed = event.type === 'KILL';
    if (!killed && event.type !== 'STARVE') continue;
    const id = killed ? event.victim_id : event.unit_id;
    const faction = killed ? event.victim_faction : event.faction;
    checkFaction(header, faction, 'events.' + (killed ? 'victim_faction' : 'faction'));
    if (tick === 0 && !lives.has(id)) lives.set(id, { faction, bornTick: 0, deathTick: null, deathType: null });
    const life = lives.get(id);
    if (!life || life.faction !== faction || survivors.has(id) || life.deathTick !== null) {
      fail('events.' + (killed ? 'victim_id' : 'unit_id') + ' 死亡记录与单位快照不符 ' + id);
    }
    life.deathTick = tick;
    life.deathType = event.type;
    current[faction].deaths++;
  }
  for (const u of previous?.units ?? []) {
    if (!survivors.has(u.id) && lives.get(u.id).deathTick !== tick) fail('units.id ' + u.id + ' 缺少死亡事件');
  }
  function actor(id, faction, path) {
    const life = lives.get(id);
    if (!life || life.faction !== faction || life.deathTick !== null && life.deathTick < tick) {
      fail('events.' + path + ' 引用的单位或流派无效 ' + id);
    }
  }
  const signals = new Map();
  for (const signal of frame.signals) {
    checkFaction(header, signal.faction, 'signals.faction');
    checkPosition(header, signal.x, signal.y, 'signals');
    if (signals.has(signal.id)) fail('signals.id 重复');
    const emitter = lives.get(signal.emitter_id);
    if (!emitter || emitter.faction !== signal.faction) fail('signals.emitter_id 引用未知单位或流派');
    if (signal.tick_emitted > tick || signal.expires_at_tick <= tick) fail('signals 活跃时间与帧 tick 不符');
    signals.set(signal.id, signal);
  }
  for (const e of frame.events) {
    checkPosition(header, e.x, e.y, 'events');
    if (own(e, 'faction')) checkFaction(header, e.faction, 'events.faction');
    switch (e.type) {
      case 'ATTACK':
        actor(e.attacker_id, e.attacker_faction, 'attacker_id / attacker_faction');
        actor(e.target_id, e.target_faction, 'target_id / target_faction');
        break;
      case 'KILL':
        actor(e.killer_id, e.killer_faction, 'killer_id / killer_faction');
        current[e.killer_faction].kills++;
        break;
      case 'REPRODUCE':
        actor(e.parent_id, e.faction, 'parent_id');
        actor(e.child_id, e.faction, 'child_id');
        if (lives.get(e.child_id).bornTick !== tick || !childIds.delete(e.child_id)) fail('events.child_id 出生记录重复或时间不符');
        current[e.faction].births++;
        break;
      case 'BROADCAST':
        actor(e.emitter_id, e.faction, 'emitter_id');
        if (signals.get(e.signal_id)?.emitter_id !== e.emitter_id) fail('events.signal_id 引用的信号无效');
        current[e.faction].broadcasts++;
        break;
    }
  }
  return current;
}

export const eventSeverity = ['KILL', 'ATTACK', 'BROADCAST', 'REPRODUCE', 'STARVE'];

export function compareStandings(stats, a, b) {
  return stats[b].alive - stats[a].alive || stats[b].energy - stats[a].energy || a - b;
}

function makeEventIndex() {
  const ticksByType = Object.fromEntries(['ALL', ...eventSeverity].map(type => [type, []]));
  const frameSummaries = [];
  const milestones = new Map();
  const eliminated = new Set();
  let previousLeader = null;

  function addFrame(frame, stats, previous, factions) {
    const {tick, events} = frame;
    const kinds = new Set(events.map(event => event.type));
    const types = eventSeverity.filter(type => kinds.has(type));
    const highlights = [];
    if (kinds.has('KILL') && ticksByType.KILL.length === 0) {
      const kill = events.find(e => e.type === 'KILL');
      const {killer_faction: attacker, victim_faction: victim, x, y} = kill;
      const detail = factions[attacker].strategy_name + ' #' + kill.killer_id + ' 击杀 ' +
        factions[victim].strategy_name + ' #' + kill.victim_id + '，赏金 +' + kill.bounty;
      highlights.push({kind:'FIRST_BLOOD', title:'首次击杀', detail, faction:attacker, x, y});
    }
    if (types.length) ticksByType.ALL.push(tick);
    for (const type of types) ticksByType[type].push(tick);
    frameSummaries.push({count:events.length, severity:types[0] ?? null, types});

    let leader = 0;
    for (let faction = 0; faction < stats.length; faction++) {
      if (compareStandings(stats, faction, leader) < 0) leader = faction;
      // Tick 0 is already settled. A recorded death also establishes an initial population.
      const hadUnits = tick === 0 ? stats[faction].deaths > 0 : previous[faction].alive > 0;
      if (!hadUnits || stats[faction].alive > 0 || eliminated.has(faction)) continue;
      eliminated.add(faction);
      const death = events.findLast(e => e.type === 'KILL' && e.victim_faction === faction ||
        e.type === 'STARVE' && e.faction === faction);
      const detail = factions[faction].strategy_name + ' 最后一名单位 #' + (death.victim_id ?? death.unit_id) +
        (death.type === 'KILL' ? ' 阵亡' : ' 饥饿死亡');
      highlights.push({kind:'ELIMINATION', title:'流派淘汰', detail, faction, x:death.x, y:death.y});
    }
    if (previousLeader !== null && leader !== previousLeader) {
      const unit = frame.units.find(u => u.faction === leader);
      const detail = factions[leader].strategy_name + ' 超越 ' + factions[previousLeader].strategy_name;
      highlights.push({kind:'LEAD_CHANGE', title:'领跑易主', detail, faction:leader, x:unit?.x ?? null, y:unit?.y ?? null});
    }
    previousLeader = leader;
    if (highlights.length) milestones.set(tick, highlights);
  }
  return {index:{ticksByType, frameSummaries, milestones}, addFrame};
}

export function parseReplay(text, schema) {
  const validate = schemaValidator(schema);
  const lines = text.replace(/^\uFEFF/, '').replace(/(?:\r?\n)$/, '').split('\n');
  const frames = [];
  const stats = [];
  const lives = new Map();
  const events = makeEventIndex();
  let header, seedText, summary;
  for (let i = 0; i < lines.length; i++) {
    try {
      let row;
      try { row = JSON.parse(lines[i]); }
      catch { fail('JSON 格式损坏或存在空行'); }
      const expected = i === 0 ? 'header' : i === lines.length - 1 ? 'summary' : 'frame';
      if (row?.record_type !== expected) fail('此处应为 ' + expected + ' 记录');
      validate(row, expected);
      if (expected === 'header') {
        header = row;
        seedText = exactSeed(lines[i]);
        header.factions.sort((a, b) => a.faction_index - b.faction_index);
        if (header.factions.some((f, index) => f.faction_index !== index)) fail('faction_index 应从 0 起连续且唯一');
        for (const [x, y] of header.initial_regen_tiles) checkPosition(header, x, y, 'initial_regen_tiles');
      } else if (expected === 'frame') {
        if (row.tick !== frames.length) fail('tick 应为 ' + frames.length + '，实际为 ' + row.tick);
        const previousStats = stats.at(-1) ?? header.factions.map(() =>
          ({ alive: 0, energy: 0, kills: 0, deaths: 0, births: 0, broadcasts: 0 }));
        const currentStats = recordFrame(header, row, frames.at(-1), previousStats, lives);
        events.addFrame(row, currentStats, previousStats, header.factions);
        stats.push(currentStats);
        frames.push(row);
      } else {
        if (!frames.length) fail('缺少 frame 记录');
        if (exactSeed(lines[i]) !== seedText) fail('summary.seed 与 header.seed 不一致');
        if (row.total_ticks !== frames.length) fail('summary.total_ticks 与 frame 数量不一致');
        if (row.winner_faction !== null) checkFaction(header, row.winner_faction, 'summary.winner_faction');
        const ranked = new Set();
        for (const entry of row.rankings) {
          checkFaction(header, entry.faction_index, 'rankings.faction_index');
          if (ranked.has(entry.faction_index)) fail('rankings.faction_index 重复');
          if (entry.rank > header.factions.length) fail('rankings.rank 超出流派数');
          if (entry.strategy_id !== header.factions[entry.faction_index].strategy_id) fail('rankings.strategy_id 与 header 不符');
          ranked.add(entry.faction_index);
        }
        if (ranked.size !== header.factions.length) fail('rankings 缺少参战流派');
        summary = row;
      }
      checkNumberTokens(lines[i]);
    } catch (err) {
      throw new Error('第 ' + (i + 1) + ' 行：' + err.message);
    }
  }
  if (!summary) fail('回放缺少 frame 或末行 summary');
  return { header, frames, summary, seedText, stats, lives, eventIndex: events.index };
}
