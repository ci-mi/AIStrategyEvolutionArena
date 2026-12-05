import { getFactionStyle, drawFactionShape } from './factions.js';

import {home, clamp} from './camera.js';

const BACKGROUND = '#090C11';
const INK = '#070A10';
const TAU = Math.PI * 2;
const SIGNALS = {
  RICH_ORE: { color: '#f2be66', column: 0, row: 0 },
  HELP: { color: '#74dfe5', column: 1, row: 0 },
  RALLY: { color: '#c3a1ff', column: 0, row: 1 },
  DANGER: { color: '#ff897e', column: 1, row: 1 },
};

// Interpolate once. The replay's own resource cap determines which shade a cell uses.
const oreStops = [
  [0, [28, 25, 21]], [0.22, [62, 48, 26]], [0.50, [122, 90, 34]],
  [0.80, [184, 132, 40]], [1, [236, 180, 72]],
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
  ctx.fillStyle = '#0D121B';
  ctx.fillRect(0, 0, width, height);
  // One dashed path paints alternating cells in O(rows) drawing commands.
  ctx.beginPath();
  ctx.lineWidth = cell;
  ctx.lineCap = 'butt';
  ctx.setLineDash([cell, cell]);
  for (let row = 0; row < rows; row++) {
    const y = (row + 0.5) * cell;
    line(ctx, row % 2 ? 0 : cell, y, width, y);
  }
  ctx.strokeStyle = '#101723';
  ctx.stroke();
  ctx.setLineDash([]);
  const inset = cell >= 8 ? Math.max(0.8, cell * 0.08) : 0;
  for (const [x, y, amount] of resources) {
    ctx.fillStyle = oreScale[Math.min(100, Math.round(amount * 100 / cap))];
    ctx.fillRect(x * cell + inset, y * cell + inset, cell - 2 * inset, cell - 2 * inset);
  }

  // Two path strokes cover the entire grid, including non-square maps.
  for (const major of [false, true]) {
    ctx.beginPath();
    ctx.lineWidth = major ? 1 : 0.65;
    ctx.strokeStyle = major ? 'rgba(148, 163, 184, 0.22)' : 'rgba(148, 163, 184, 0.08)';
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
    diamond(ctx, (x + 0.80) * cell, (y + 0.20) * cell, Math.max(0.7, cell * 0.125));
  }
  ctx.fillStyle = '#FDE68A';
  ctx.fill();
  ctx.strokeStyle = '#49391D';
  ctx.lineWidth = Math.min(1.2, cell * 0.05);
  ctx.stroke();
}

function drawAxes(ctx, board, clip) {
  const {cell, rows, columns} = board;
  const {x: left, y: top, width, height} = clip;
  const stride = Math.max(1, 2 ** Math.ceil(Math.log2(35 / cell)));
  ctx.font = '12px Consolas, monospace';
  ctx.fillStyle = '#8FA0B8';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  for (let x = 0; x < columns; x += stride) {
    const cx = board.x + (x + .5) * cell;
    if (cx >= left + 7 && cx <= left + width - 10)
      ctx.fillText(String(x).padStart(2, '0'), cx, top - 5);
  }
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let y = 0; y < rows; y += stride) {
    const cy = board.y + (y + .5) * cell;
    if (cy >= top + 6 && cy <= top + height - 6)
      ctx.fillText(String(y).padStart(2, '0'), left - 6, cy);
  }
  ctx.lineWidth = 1;
  ctx.strokeStyle = '#334155';
  ctx.strokeRect(left, top, width, height);
  ctx.strokeStyle = '#64748B';
  ctx.lineWidth = 1.6;
  brackets(ctx, left - 1, top - 1, width + 2, height + 2, Math.min(cell, 8));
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
    case 'GUARD':
      ctx.moveTo(x-r*.5,y-r*.5);ctx.lineTo(x+r*.5,y-r*.5);
      ctx.lineTo(x+r*.4,y+r*.2);ctx.lineTo(x,y+r*.65);ctx.lineTo(x-r*.4,y+r*.2);ctx.closePath();
      break;
    case 'FOLLOW':
      line(ctx,x-r*.7,y,x-r*.3,y);
      // The shared arrow points in the direction of travel.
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

function drawUnit(ctx, unit, cell, maxEnergy, highlightedFaction) {
  const x = (unit.x + 0.5) * cell;
  const y = (unit.y + 0.42) * cell;
  const r = cell < 8 ? Math.max(cell * .42, 3.2) : cell * .39;
  const style = getFactionStyle(unit.faction);
  if (highlightedFaction != null) {
    if (highlightedFaction === unit.faction) {
      ctx.beginPath();
      ring(ctx, x, y, r * 1.32);
      ctx.fillStyle = style.soft;
      ctx.fill();
      ctx.strokeStyle = style.ink;
      ctx.lineWidth = Math.min(1.5, cell * 0.07);
      ctx.stroke();
    } else {
      ctx.globalAlpha = 0.25;
    }
  }

  if (cell < 8) {
    ctx.beginPath();
    ring(ctx, x, y, r + 1.4);
    ctx.fillStyle = style.soft;
    ctx.fill();
  }
  ctx.beginPath();
  drawFactionShape(ctx, style.shape, x, y, r);
  ctx.fillStyle = style.fill;
  ctx.fill();
  ctx.strokeStyle = INK;
  ctx.lineWidth = Math.min(2.2, Math.max(1, cell * 0.11));
  ctx.stroke();
  if (cell < 8) {
    ctx.globalAlpha = 1;
    return;
  }
  ctx.beginPath();
  drawFactionShape(ctx, style.shape, x, y, r * 0.84);
  ctx.strokeStyle = style.ink;
  ctx.lineWidth = Math.min(1, r * 0.1);
  ctx.stroke();
  ctx.fillStyle = style.symbol;
  ctx.strokeStyle = style.symbol;
  ctx.lineWidth = Math.min(2, r * 0.22);
  actionMark(ctx, unit.action, x, y, r * 0.54);

  const length = cell * 0.78;
  const thickness = Math.min(3.4, Math.max(1.8, cell * 0.13));
  const barX = x - length / 2;
  const barY = (unit.y + 1) * cell - thickness;
  const ratio = Math.min(1, unit.energy / maxEnergy);
  const rim = Math.min(0.5, thickness * 0.12);
  ctx.fillStyle = INK;
  ctx.fillRect(barX - rim, barY - rim, length + rim * 2, thickness + rim);
  ctx.fillStyle = ratio < 0.25 ? '#FF5C6C' : ratio < 0.55 ? '#F5B942' : '#4ADE80';
  ctx.fillRect(barX, barY, length * ratio, thickness - rim);
  ctx.globalAlpha = 1;
}

// ATTACK gives the target's position before movement. An attacker can die during
// the same tick, including tick zero when there is no previous snapshot.
function drawEvents(ctx, frame, previous, cell, phase) {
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
    if (phase < 1) {
      ctx.beginPath();
      ctx.globalAlpha = 0.7 * (1 - phase);
      ctx.strokeStyle = eventColors[event.type];
      ctx.lineWidth = 1.5;
      ring(ctx, x, y, cell * (0.53 + 0.54 * phase));
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    ctx.beginPath();
    ctx.lineWidth = Math.min(2.5, Math.max(1, cell * 0.14));
    switch (event.type) {
      case 'ATTACK': {
        const source = positions.get(event.attacker_id);
        ctx.strokeStyle = '#FF9F43';
        if (source) line(ctx, (source.x + 0.5) * cell, (source.y + 0.5) * cell, x, y);
        for (let i = 0; i < 4; i++) {
          const angle = (i + 0.5) * Math.PI / 2;
          line(ctx, x + Math.cos(angle) * r * 0.65, y + Math.sin(angle) * r * 0.65,
            x + Math.cos(angle) * r * 1.22, y + Math.sin(angle) * r * 1.22);
        }
        break;
      }
      case 'KILL':
        ctx.strokeStyle = '#FF4D6A';
        ring(ctx, x, y, r * 1.23);
        ring(ctx, x, y, r * 0.95);
        ctx.stroke();
        ctx.beginPath();
        ctx.lineWidth = Math.min(4, Math.max(1.4, cell * 0.16));
        line(ctx, x - r * 0.68, y - r * 0.68, x + r * 0.68, y + r * 0.68);
        line(ctx, x + r * 0.68, y - r * 0.68, x - r * 0.68, y + r * 0.68);
        break;
      case 'REPRODUCE':
        ctx.strokeStyle = getFactionStyle(event.faction).ink;
        ring(ctx, x, y, r * 1.22);
        ring(ctx, x, y, r * 0.88);
        break;
      case 'STARVE':
        ctx.strokeStyle = '#F5B942';
        diamond(ctx, x, y, r * 1.16);
        ctx.stroke();
        ctx.beginPath();
        ctx.strokeStyle = '#CBD5E1';
        ctx.moveTo(x - r * 0.49, y - r * 0.56);
        ctx.lineTo(x + r * 0.49, y - r * 0.56);
        ctx.lineTo(x - r * 0.49, y + r * 0.56);
        ctx.lineTo(x + r * 0.49, y + r * 0.56);
        ctx.closePath();
        break;
      case 'BROADCAST':
        ctx.strokeStyle = getFactionStyle(event.faction).ink;
        ring(ctx, x, y, r * 1.04);
        break;
      default:
        continue;
    }
    ctx.stroke();
  }
}

const eventColors = {
  KILL: '#FF4D6A', BROADCAST: '#38BDF8', ATTACK: '#FF9F43', REPRODUCE: '#A3E635', STARVE: '#CBD5E1',
};
const calloutPriority = ['KILL', 'BROADCAST', 'ATTACK', 'REPRODUCE', 'STARVE'];
const signalNames = { RICH_ORE: '富矿', HELP: '求援', RALLY: '集结', DANGER: '危险' };

function calloutText(event) {
  switch (event.type) {
    case 'KILL': return '击杀 #' + event.victim_id;
    case 'BROADCAST': return signalNames[event.signal_type];
    case 'ATTACK': return '交火 -' + event.damage;
    case 'REPRODUCE': return '繁殖';
    case 'STARVE': return '饥饿';
  }
}

function intersects(a, b) {
  return a.x < b.x + b.w + 2 && b.x < a.x + a.w + 2 &&
    a.y < b.y + b.h + 2 && b.y < a.y + a.h + 2;
}

function drawCallouts(ctx, events, board, clip) {
  const {cell} = board;
  const {width, height} = clip;
  const left = clip.x - board.x, top = clip.y - board.y;
  if (cell < 12 || !events.length) return;
  const selected = [];
  for (const type of calloutPriority) {
    for (const event of events) {
      if (type !== event.type || selected.some(other => other.x === event.x && other.y === event.y)) continue;
      const x = (event.x + .5) * cell, y = (event.y + .5) * cell;
      if (x < left || x >= left + width || y < top || y >= top + height) continue;
      selected.push(event);
      if (selected.length === 3) break;
    }
    if (selected.length === 3) break;
  }

  // Keep the underlying event glyphs visible, even when several land on a map edge.
  const obstacles = selected.map(event => ({
    x: event.x * cell, y: event.y * cell, w: cell, h: cell,
  }));
  const tags = [];
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const event of selected) {
    const label = calloutText(event);
    const w = Math.min(width - 4, Math.ceil(ctx.measureText(label).width) + 10);
    const h = 18;
    const anchorX = (event.x + 0.5) * cell;
    const anchorY = (event.y + 0.5) * cell;
    const x = Math.max(left + 2, Math.min(left + width - w - 2, anchorX - w / 2));
    const clearance = cell * 0.58 + 2;
    let tag = null;
    for (let offset = 0; offset < height && !tag; offset += h + 3) {
      for (const y of [anchorY - clearance - h - offset, anchorY + clearance + offset]) {
        const candidate = { x, y, w, h };
        if (y >= top + 2 && y + h <= top + height - 2 && !obstacles.some(rect => intersects(rect, candidate))) {
          tag = candidate;
          break;
        }
      }
    }
    if (!tag) continue;
    obstacles.push(tag);
    const color = eventColors[event.type];
    tags.push({ ...tag, label, color });
    const edgeY = tag.y < anchorY ? tag.y + h : tag.y;
    ctx.beginPath();
    line(ctx, anchorX, edgeY, anchorX, anchorY + Math.sign(edgeY - anchorY) * cell * 0.4);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  // Paint every label over the leader lines, including those of adjacent events.
  for (const { x, y, w, h, label, color } of tags) {
    ctx.fillStyle = '#0B0E14';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = color;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    ctx.fillStyle = '#E8EEF7';
    ctx.fillText(label, x + 5, y + h / 2);
  }
}

function drawFocus(ctx, board, view, phase) {
  const { cell } = board;
  if (view.hoverCell) {
    const { x, y } = view.hoverCell;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.fillRect(x * cell, y * cell, cell, cell);
    ctx.strokeStyle = 'rgba(248, 250, 252, 0.72)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x * cell + 0.5, y * cell + 0.5, cell - 1, cell - 1);
  }
  if (view.highlightedEvent) {
    const { x, y, type } = view.highlightedEvent;
    const cx = (x + 0.5) * cell;
    const cy = (y + 0.5) * cell;
    ctx.beginPath();
    ring(ctx, cx, cy, cell * (0.77 + phase * 0.28));
    ctx.strokeStyle = '#F5B942';
    ctx.lineWidth = 1.4;
    ctx.stroke();
    brackets(ctx, cx - cell * 0.62, cy - cell * 0.62, cell * 1.24, cell * 1.24, cell * 0.29);
    ctx.strokeStyle = eventColors[type] ?? '#F5B942';
    ctx.lineWidth = 2;
    brackets(ctx, cx - cell * 0.44, cy - cell * 0.44, cell * 0.88, cell * 0.88, cell * 0.24);
  }
}

export class ArenaRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.board = null;
    this.camera = home();
    this.motion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    this.occupied = new Map();
  }

  draw(replay, tick, selectedId, layers = {}, viewState = {}) {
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
    const baseCell = Math.min((width - padX - 9) / columns, (height - padY - 9) / rows);
    if (baseCell <= 0 || !frame) return;
    const base = {
      x: padX + (width - padX - 9 - columns * baseCell) / 2,
      y: padY + (height - padY - 9 - rows * baseCell) / 2,
      width: columns * baseCell, height: rows * baseCell, columns, rows, cell:baseCell,
    };
    this.baseBoard = base;
    this.viewport = {x:padX, y:padY, width:width-padX-9, height:height-padY-9};
    this.camera = clamp(this.camera, this.viewport, base);
    const {scale, panX, panY} = this.camera;
    const board = {...base, x:base.x + panX, y:base.y + panY,
      cell:base.cell * scale, width:base.width * scale, height:base.height * scale};
    const {cell} = board;
    this.board = board;
    const left = Math.max(board.x, padX), top = Math.max(board.y, padY);
    this.clip = {x:left, y:top, width:Math.min(width-9, board.x+board.width)-left,
      height:Math.min(height-9, board.y+board.height)-top};
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, this.clip.width, this.clip.height);
    ctx.clip();
    ctx.translate(board.x, board.y);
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
      drawUnit(ctx, unit, cell, rules.max_energy, viewState.highlightedFaction);
    }
    if (signals) drawBadges(ctx, signals.badges, cell);
    const phase = this.motion?.matches ? 1 : (viewState.pulsePhase ?? 1);
    if (layers.events !== false) drawEvents(ctx, frame, replay.frames[tick - 1], cell, phase);
    if (selected) {
      const x = selected.x * cell;
      const y = selected.y * cell;
      const inset = Math.min(1, cell * 0.08);
      ctx.strokeStyle = '#070A10';
      ctx.lineWidth = Math.min(4, cell * 0.24);
      brackets(ctx, x + inset, y + inset, cell - 2 * inset, cell - 2 * inset, cell * 0.28);
      ctx.strokeStyle = '#FFF2B5';
      ctx.lineWidth = Math.min(2.2, cell * 0.13);
      brackets(ctx, x + inset, y + inset, cell - 2 * inset, cell - 2 * inset, cell * 0.28);
    }
    drawFocus(ctx, board, viewState, phase);
    if (layers.events !== false) drawCallouts(ctx, frame.events, board, this.clip);
    ctx.restore();
    drawAxes(ctx, board, this.clip);
  }

  cellAt(clientX, clientY) {
    const board = this.board;
    if (!board) return null;
    const bounds = this.canvas.getBoundingClientRect();
    const px = clientX - bounds.left, py = clientY - bounds.top;
    const clip = this.clip;
    if (px < clip.x || px >= clip.x + clip.width || py < clip.y || py >= clip.y + clip.height) return null;
    const x = Math.floor((px - board.x) / board.cell);
    const y = Math.floor((py - board.y) / board.cell);
    if (x < 0 || y < 0 || x >= board.columns || y >= board.rows) return null;
    return { x, y };
  }

  hitTest(clientX, clientY) {
    const cell = this.cellAt(clientX, clientY);
    return cell ? this.occupied.get(cell.y * this.board.columns + cell.x) ?? null : null;
  }
}
