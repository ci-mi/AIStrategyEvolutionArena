const BACKGROUND = '#0d1718';
const PLOT = '#112022';
const INK = '#112023';
const TAU = Math.PI * 2;
const SIGNALS = {
  RICH_ORE: { color: '#f2be66', column: 0, row: 0 },
  HELP: { color: '#74dfe5', column: 1, row: 0 },
  RALLY: { color: '#c3a1ff', column: 0, row: 1 },
  DANGER: { color: '#ff897e', column: 1, row: 1 },
};

// Interpolate once. The replay's own resource cap determines which shade a cell uses.
const oreStops = [
  [0, [21, 43, 45]], [0.18, [32, 78, 76]], [0.35, [65, 111, 93]],
  [0.60, [155, 139, 81]], [1, [233, 180, 89]],
];
const oreScale = Array.from({ length: 101 }, (_, percent) => {
  const t = percent / 100;
  const end = oreStops.findIndex(([position]) => position >= t);
  const [a, start] = oreStops[Math.max(0, end - 1)];
  const [b, finish] = oreStops[end];
  const mix = a === b ? 0 : (t - a) / (b - a);
  return 'rgb(' + start.map((c, i) => Math.round(c + (finish[i] - c) * mix)).join(',') + ')';
});

function line(path, x1, y1, x2, y2) {
  path.moveTo(x1, y1);
  path.lineTo(x2, y2);
}

function diamond(path, x, y, radius) {
  path.moveTo(x, y - radius);
  path.lineTo(x + radius, y);
  path.lineTo(x, y + radius);
  path.lineTo(x - radius, y);
  path.closePath();
}

function ring(path, x, y, radius) {
  path.moveTo(x + radius, y);
  path.arc(x, y, radius, 0, TAU);
}

function brackets(ctx, x, y, width, height, length) {
  ctx.beginPath();
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      const cx = sx === 1 ? x : x + width;
      const cy = sy === 1 ? y : y + height;
      ctx.moveTo(cx + sx * length, cy);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx, cy + sy * length);
    }
  }
  ctx.stroke();
}

function drawGrid(ctx, board, resources, cap) {
  const { cell, columns, rows, width, height } = board;
  ctx.fillStyle = PLOT;
  ctx.fillRect(0, 0, width, height);
  for (const [x, y, amount] of resources) {
    ctx.fillStyle = oreScale[Math.min(100, Math.round(amount * 100 / cap))];
    ctx.fillRect(x * cell, y * cell, cell, cell);
  }

  // Two path strokes cover the entire grid, including non-square maps.
  for (const major of [false, true]) {
    ctx.beginPath();
    ctx.lineWidth = major ? 1 : 0.65;
    ctx.strokeStyle = major ? '#63908a58' : '#57827f3d';
    for (let x = 0; x <= columns; x++) {
      if ((x % 4 === 0) === major) line(ctx, x * cell, 0, x * cell, height);
    }
    for (let y = 0; y <= rows; y++) {
      if ((y % 4 === 0) === major) line(ctx, 0, y * cell, width, y * cell);
    }
    ctx.stroke();
  }
}

function drawRegeneration(ctx, tiles, cell) {
  ctx.beginPath();
  for (const [x, y] of tiles) {
    const left = x * cell;
    const top = y * cell;
    const inset = cell * 0.17;
    ctx.moveTo(left + cell * 0.49, top + inset);
    ctx.lineTo(left + inset, top + inset);
    ctx.lineTo(left + inset, top + cell * 0.49);
    if (cell >= 9) diamond(ctx, left + cell * 0.64, top + cell * 0.64, cell * 0.075);
  }
  ctx.strokeStyle = '#e4e2a4c4';
  ctx.lineWidth = Math.min(1.5, Math.max(0.7, cell * 0.09));
  ctx.stroke();
}

function drawAxes(ctx, board) {
  const { cell, width, height, rows, columns } = board;
  const stride = Math.max(1, 2 ** Math.ceil(Math.log2(35 / cell)));
  ctx.font = '12px Consolas, monospace';
  ctx.fillStyle = '#8da4a0';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  for (let x = 0; x < columns; x += stride) {
    ctx.fillText(String(x).padStart(2, '0'), (x + 0.5) * cell, -5);
  }
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let y = 0; y < rows; y += stride) {
    ctx.fillText(String(y).padStart(2, '0'), -6, (y + 0.5) * cell);
  }
  ctx.lineWidth = 1;
  ctx.strokeStyle = '#65847d';
  brackets(ctx, -1, -1, width + 2, height + 2, Math.min(cell, 8));
}

function drawRanges(ctx, unit, cell, rules) {
  const x = (unit.x + 0.5) * cell;
  const y = (unit.y + 0.5) * cell;
  for (const [radius, color, dashed] of [
    [rules.signal_radius, '#c3a1ff', true], [rules.vision_radius, '#98e4c7', false],
  ]) {
    ctx.beginPath();
    diamond(ctx, x, y, (radius + 0.5) * cell);
    ctx.fillStyle = color + '0b';
    ctx.fill();
    ctx.setLineDash(dashed ? [5, 4] : []);
    ctx.strokeStyle = color + 'c9';
    ctx.lineWidth = 1.3;
    ctx.stroke();
  }
  ctx.setLineDash([]);
}

function signalGroups(signals, columns) {
  const waves = new Map();
  const badges = new Map();
  for (const signal of signals) {
    const type = signal.signal_type;
    const key = type + signal.tick_emitted;
    if (!waves.has(key)) waves.set(key, []);
    waves.get(key).push(signal);
    // Multiple active emissions of the same type in one cell share one badge.
    badges.set(type + ':' + (signal.y * columns + signal.x), signal);
  }
  return { waves, badges };
}

function drawWaves(ctx, groups, tick, cell, rules) {
  for (const emissions of groups.values()) {
    const { signal_type, tick_emitted } = emissions[0];
    const progress = Math.min(1, (tick - tick_emitted + 1) / rules.signal_ttl);
    const radius = Math.max(cell * 0.5, progress * rules.signal_radius * cell);
    ctx.beginPath();
    for (const signal of emissions) {
      diamond(ctx, (signal.x + 0.5) * cell, (signal.y + 0.5) * cell, radius);
    }
    ctx.strokeStyle = SIGNALS[signal_type].color;
    ctx.globalAlpha = 0.72 - progress * 0.34;
    ctx.lineWidth = Math.min(2, Math.max(1, cell * 0.09));
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
}

function drawBadges(ctx, badges, cell) {
  for (const signal of badges.values()) {
    const type = signal.signal_type;
    const { color, column, row } = SIGNALS[type];
    const x = (signal.x + (column ? 0.83 : 0.17)) * cell;
    const y = (signal.y + (row ? 0.83 : 0.17)) * cell;
    const r = Math.min(7, Math.max(cell * 0.22, 1));
    ctx.beginPath();
    ring(ctx, x, y, r);
    ctx.fillStyle = INK;
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(0.65, r * 0.22);
    ctx.stroke();
    ctx.beginPath();
    if (type === 'RICH_ORE') {
      diamond(ctx, x, y, r * 0.54);
    } else if (type === 'HELP') {
      line(ctx, x - r * 0.54, y, x + r * 0.54, y);
      line(ctx, x, y - r * 0.54, x, y + r * 0.54);
    } else if (type === 'RALLY') {
      ctx.moveTo(x - r * 0.32, y + r * 0.62);
      ctx.lineTo(x - r * 0.32, y - r * 0.55);
      ctx.lineTo(x + r * 0.55, y - r * 0.27);
      ctx.lineTo(x - r * 0.32, y);
    } else {
      line(ctx, x, y - r * 0.62, x, y + r * 0.10);
      line(ctx, x, y + r * 0.39, x, y + r * 0.60);
    }
    ctx.stroke();
  }
}

function actionMark(ctx, action, x, y, r) {
  ctx.beginPath();
  switch (action) {
    case 'MOVE':
      ctx.moveTo(x - r * 0.42, y - r * 0.65);
      ctx.lineTo(x + r * 0.48, y);
      ctx.lineTo(x - r * 0.42, y + r * 0.65);
      break;
    case 'HARVEST':
      line(ctx, x - r * 0.6, y + r * 0.65, x + r * 0.37, y - r * 0.48);
      ctx.moveTo(x - r * 0.42, y - r * 0.70);
      ctx.quadraticCurveTo(x + r * 0.36, y - r * 0.65, x + r * 0.75, y + r * 0.15);
      break;
    case 'ATTACK':
      line(ctx, x - r * 0.65, y + r * 0.65, x + r * 0.72, y - r * 0.72);
      line(ctx, x - r * 0.65, y, x, y + r * 0.65);
      break;
    case 'BROADCAST':
      ctx.arc(x - r * 0.58, y + r * 0.55, r * 1.15, -Math.PI / 2, 0);
      ctx.moveTo(x - r * 0.58, y + r * 0.04);
      ctx.arc(x - r * 0.58, y + r * 0.55, r * 0.51, -Math.PI / 2, 0);
      break;
    case 'REPRODUCE':
      line(ctx, x - r * 0.70, y, x + r * 0.70, y);
      line(ctx, x, y - r * 0.70, x, y + r * 0.70);
      break;
    case 'IDLE':
      ring(ctx, x, y, r * 0.32);
      ctx.fill();
      return;
  }
  ctx.stroke();
}

function factionPalette(factions) {
  return new Map(factions.map(({ faction_index, color_hint }) => {
    const [r, g, b] = color_hint.slice(1).match(/../g).map(v => parseInt(v, 16));
    const luminance = r * 0.2126 + g * 0.7152 + b * 0.0722;
    return [faction_index, { color: color_hint, symbol: luminance > 150 ? INK : '#f1f5e8' }];
  }));
}

function drawUnit(ctx, unit, cell, palette, maxEnergy) {
  const x = (unit.x + 0.5) * cell;
  const y = (unit.y + 0.43) * cell;
  const r = cell * 0.34;
  const { color, symbol } = palette.get(unit.faction);
  ctx.beginPath();
  ring(ctx, x, y, r);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.strokeStyle = '#d6f0e2aa';
  ctx.lineWidth = Math.min(1.2, cell * 0.055);
  ctx.stroke();
  ctx.fillStyle = symbol;
  ctx.strokeStyle = symbol;
  ctx.lineWidth = Math.min(2.3, r * 0.31);
  actionMark(ctx, unit.action, x, y, r * 0.72);
  const length = cell * 0.72;
  const thickness = Math.min(3, cell * 0.115);
  const barX = x - length / 2;
  const barY = (unit.y + 0.84) * cell;
  ctx.fillStyle = '#061010';
  ctx.fillRect(barX, barY, length, thickness);
  ctx.fillStyle = '#c7f0b5';
  ctx.fillRect(barX, barY, length * Math.min(1, unit.energy / maxEnergy), thickness);
}

// ATTACK gives the target's position before movement. An attacker can die during
// the same tick, including tick zero when there is no previous snapshot.
function drawEvents(ctx, frame, previous, cell) {
  if (!frame.events.length) return;
  const positions = new Map();
  if (frame.events.some(event => event.type === 'ATTACK')) {
    for (const unit of previous?.units ?? []) positions.set(unit.id, unit);
    for (const unit of frame.units) positions.set(unit.id, unit);
    for (const event of frame.events) {
      if (event.type === 'KILL') positions.set(event.victim_id, event);
      if (event.type === 'STARVE') positions.set(event.unit_id, event);
    }
  }
  for (const event of frame.events) {
    const x = (event.x + 0.5) * cell;
    const y = (event.y + 0.5) * cell;
    const r = cell * 0.46;
    ctx.beginPath();
    ctx.lineWidth = Math.min(2.5, Math.max(1, cell * 0.14));
    switch (event.type) {
      case 'ATTACK': {
        const source = positions.get(event.attacker_id);
        ctx.strokeStyle = '#ffb075';
        if (source) line(ctx, (source.x + 0.5) * cell, (source.y + 0.5) * cell, x, y);
        for (let i = 0; i < 4; i++) {
          const angle = (i + 0.5) * Math.PI / 2;
          line(ctx, x + Math.cos(angle) * r * 0.65, y + Math.sin(angle) * r * 0.65,
            x + Math.cos(angle) * r * 1.22, y + Math.sin(angle) * r * 1.22);
        }
        break;
      }
      case 'KILL':
        ctx.strokeStyle = '#ff776c';
        line(ctx, x - r, y - r, x + r, y + r);
        line(ctx, x + r, y - r, x - r, y + r);
        break;
      case 'REPRODUCE':
        ctx.strokeStyle = '#a9ed9d';
        ring(ctx, x, y, cell * 0.53);
        break;
      case 'STARVE':
        ctx.strokeStyle = '#c9cdcf';
        ctx.moveTo(x - r * 0.6, y - r);
        ctx.lineTo(x + r * 0.6, y - r);
        ctx.lineTo(x - r * 0.6, y + r);
        ctx.lineTo(x + r * 0.6, y + r);
        ctx.closePath();
        break;
      default:
        continue;
    }
    ctx.stroke();
  }
}

export class ArenaRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.board = null;
    this.occupied = new Map();
  }

  draw(replay, tick, selectedId, layers = {}) {
    const { canvas, ctx } = this;
    const { width, height } = canvas.getBoundingClientRect();
    this.board = null;
    this.occupied.clear();
    if (width < 1 || height < 1) return;
    const dpr = globalThis.devicePixelRatio || 1;
    const pixelWidth = Math.max(1, Math.round(width * dpr));
    const pixelHeight = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    ctx.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
    ctx.fillStyle = BACKGROUND;
    ctx.fillRect(0, 0, width, height);
    if (!replay) return;

    const { header } = replay;
    const frame = replay.frames[tick];
    const rules = header.rules_params;
    const columns = rules.map_width;
    const rows = rules.map_height;
    const padX = Math.min(29, width * 0.11);
    const padY = Math.min(23, height * 0.11);
    const cell = Math.min((width - padX - 9) / columns, (height - padY - 9) / rows);
    if (cell <= 0 || !frame) return;
    const board = {
      x: padX + (width - padX - 9 - columns * cell) / 2,
      y: padY + (height - padY - 9 - rows * cell) / 2,
      width: columns * cell, height: rows * cell, columns, rows, cell,
    };
    this.board = board;
    if (this.header !== header) {
      this.header = header;
      this.palette = factionPalette(header.factions);
    }
    ctx.save();
    ctx.translate(board.x, board.y);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, board.width, board.height);
    ctx.clip();
    drawGrid(ctx, board, frame.resources, rules.max_cell_resource);
    if (layers.regen !== false) drawRegeneration(ctx, header.initial_regen_tiles, cell);
    const selected = frame.units.find(unit => unit.id === selectedId);
    if (selected && layers.ranges !== false) drawRanges(ctx, selected, cell, rules);
    const signals = layers.signals !== false && frame.signals.length
      ? signalGroups(frame.signals, columns) : null;
    if (signals) drawWaves(ctx, signals.waves, frame.tick, cell, rules);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const unit of frame.units) {
      this.occupied.set(unit.y * columns + unit.x, unit.id);
      drawUnit(ctx, unit, cell, this.palette, rules.max_energy);
    }
    if (signals) drawBadges(ctx, signals.badges, cell);
    if (layers.events !== false) drawEvents(ctx, frame, replay.frames[tick - 1], cell);
    if (selected) {
      const x = selected.x * cell;
      const y = selected.y * cell;
      const inset = Math.min(1, cell * 0.08);
      ctx.strokeStyle = '#142222';
      ctx.lineWidth = Math.min(4, cell * 0.24);
      brackets(ctx, x + inset, y + inset, cell - 2 * inset, cell - 2 * inset, cell * 0.28);
      ctx.strokeStyle = '#f8ffd1';
      ctx.lineWidth = Math.min(2.2, cell * 0.13);
      brackets(ctx, x + inset, y + inset, cell - 2 * inset, cell - 2 * inset, cell * 0.28);
    }
    ctx.restore();
    drawAxes(ctx, board);
    ctx.restore();
  }

  hitTest(clientX, clientY) {
    const board = this.board;
    if (!board) return null;
    const bounds = this.canvas.getBoundingClientRect();
    const x = Math.floor((clientX - bounds.left - board.x) / board.cell);
    const y = Math.floor((clientY - bounds.top - board.y) / board.cell);
    if (x < 0 || y < 0 || x >= board.columns || y >= board.rows) return null;
    return this.occupied.get(y * board.columns + x) ?? null;
  }
}
