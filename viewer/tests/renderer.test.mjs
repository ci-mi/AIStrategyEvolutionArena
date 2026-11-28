import test from 'node:test';
import assert from 'node:assert/strict';
import { getFactionStyle, drawFactionShape } from '../src/factions.js';
import {home, clamp, zoomAt, focusCell} from '../src/camera.js';
import { ArenaRenderer } from '../src/renderer.js';

function canvasHarness() {
  const bounds = { left: 120, top: 24, width: 540, height: 380 };
  const strokes = [], fills = [], labels = [];
  const states = [];
  let path = [];
  const ctx = {
    globalAlpha: 1,
    beginPath() { path = []; },
    moveTo(...p) { path.push(['M', ...p]); },
    lineTo(...p) { path.push(['L', ...p]); },
    closePath() { path.push(['Z']); },
    stroke() { strokes.push({ color: this.strokeStyle, path: path.slice() }); },
    fill() { fills.push({ color: this.fillStyle, alpha: this.globalAlpha, path: path.slice() }); },
    fillRect(...rect) { fills.push({ color: this.fillStyle, alpha: this.globalAlpha, rect }); },
    arc(...p) { path.push(['A', ...p]); }, rect() {}, clip() {},
    strokeRect() {}, measureText(value) { return { width: [...value].length * 11 }; },
    fillText(value, x, y) { labels.push({ value, x, y }); },
    save() { states.push(this.globalAlpha); }, restore() { this.globalAlpha = states.pop(); }, translate() {}, setTransform() {}, setLineDash() {},
    quadraticCurveTo(...p) { path.push(['Q', ...p]); },
  };
  const canvas = { getContext: () => ctx, getBoundingClientRect: () => bounds };
  return { bounds, strokes, fills, labels, ctx, canvas, renderer: new ArenaRenderer(canvas) };
}

const unit = (id, x, y) => ({ id, x, y, action: 'IDLE', faction: 4, energy: 30 });
const frame = (tick, units, events = [], signals = []) =>
  ({ tick, units, events, signals, resources: [] });

function replay(frames, columns = 16, rows = 16) {
  return {
    header: {
      factions: Array.from({ length: 6 }, (_, faction_index) => ({ faction_index, color_hint: '#fcf6bb' })),
      initial_regen_tiles: [],
      rules_params: {
        map_width: columns, map_height: rows, max_cell_resource: 100,
        max_energy: 80, signal_radius: 8, vision_radius: 3, signal_ttl: 4,
      },
    },
    frames,
  };
}

test('DPR、边距和非方形网格不改变命中坐标，切帧和清空后丢弃旧命中', () => {
  const { canvas, bounds, renderer } = canvasHarness();
  const dpr = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio');
  Object.defineProperty(globalThis, 'devicePixelRatio', { value: 2, configurable: true });
  try {
    const match = replay([frame(0, [unit(51, 127, 15)]), frame(1, [])], 128, 16);
    renderer.draw(match, 0, 51);
    assert.equal(canvas.width, bounds.width * 2);
    assert.equal(canvas.height, bounds.height * 2);
    const b = renderer.board;
    const px = bounds.left + b.x + 127.95 * b.cell;
    const py = bounds.top + b.y + 15.02 * b.cell;
    assert.deepEqual(renderer.cellAt(px, py), { x: 127, y: 15 });
    assert.equal(renderer.cellAt(bounds.left + b.x - 1, py), null);
    assert.equal(renderer.hitTest(px, py), 51);
    assert.equal(renderer.hitTest(px, bounds.top + b.y - 1), null);
    assert.equal(renderer.hitTest(bounds.left + b.x + b.width + 1, py), null);
    bounds.left += 20;
    assert.equal(renderer.hitTest(px + 20, py), 51);
    renderer.draw(match, 1, 51);
    assert.equal(renderer.hitTest(px + 20, py), null);
    renderer.draw(null);
    assert.equal(renderer.hitTest(px + 20, py), null);
  } finally {
    if (dpr) Object.defineProperty(globalThis, 'devicePixelRatio', dpr);
    else delete globalThis.devicePixelRatio;
  }
});

test('第零帧同步阵亡的攻击者仍从自己的格子连向命中格', () => {
  const { strokes, renderer } = canvasHarness();
  const events = [
    { type: 'ATTACK', attacker_id: 5, target_id: 7, damage: 28, x: 5, y: 4 },
    { type: 'KILL', victim_id: 5, x: 4, y: 4 },
  ];
  const match = replay([frame(0, [], events)]);
  renderer.draw(match, 0, null);
  const c = renderer.board.cell;
  const attack = strokes.find(stroke => stroke.color === '#FF9F43');
  assert.deepEqual(attack.path.slice(0, 2), [['M', 4.5 * c, 4.5 * c], ['L', 5.5 * c, 4.5 * c]]);
  strokes.length = 0;
  renderer.draw(match, 0, null, { events: false });
  assert.equal(strokes.some(stroke => stroke.color === '#FF9F43'), false);
});

test('公开广播按年龄扩展曼哈顿波纹，跳回和关闭图层均立即生效', () => {
  const { strokes, renderer } = canvasHarness();
  const signal = { id: 1, x: 5, y: 6, signal_type: 'HELP', tick_emitted: 0 };
  const match = replay([frame(0, [], [], [signal]), frame(1, [], [], [signal])]);
  function wave(tick, visible) {
    strokes.length = 0;
    renderer.draw(match, tick, null, { signals: visible });
    return strokes.find(stroke => stroke.color === '#74dfe5')?.path;
  }
  const first = wave(0, true);
  const c = renderer.board.cell;
  assert.deepEqual(first.slice(0, 2), [['M', 5.5 * c, 4.5 * c], ['L', 7.5 * c, 6.5 * c]]);
  assert.deepEqual(wave(1, true).slice(0, 2), [['M', 5.5 * c, 2.5 * c], ['L', 9.5 * c, 6.5 * c]]);
  assert.deepEqual(wave(0, true), first);
  assert.equal(wave(1, false), undefined);
});

test('六种阵营色与轮廓跨槽位复用，在暖色矿区仍有独立边界', () => {
  const { ctx, strokes } = canvasHarness();
  const shapes = ['circle', 'diamond', 'square', 'hexagon', 'triangle', 'shield'];
  const colors = ['#38BDF8', '#FF4D6A', '#A3E635', '#C084FC', '#FB923C', '#2DD4BF'];
  for (const [i, shape] of shapes.entries()) {
    const style = getFactionStyle(i + 6);
    assert.equal(style.fill, colors[i]);
    assert.equal(style.shape, shape);
    assert.equal(style.symbol, '#090E16');
    ctx.beginPath();
    drawFactionShape(ctx, shape, 10, 10, 5);
    ctx.stroke();
  }
  assert.equal(new Set(strokes.map(stroke => JSON.stringify(stroke.path))).size, 6);
});

test('聚焦阵营淡化对手，能量警戒线及事件定位可同时显示', () => {
  const { renderer, strokes, fills } = canvasHarness();
  const units = [19, 20, 44].map((energy, index) => ({
    ...unit(index, index, 2), faction: index, energy,
  }));
  renderer.draw(replay([frame(0, units)]), 0, null, {}, {
    hoverCell: { x: 0, y: 0 }, highlightedFaction: 0, highlightedEvent: { x: 15, y: 0, type: 'KILL' },
  });
  assert.ok(fills.some(fill => fill.color === '#38BDF8' && fill.alpha === 1));
  assert.ok(fills.some(fill => fill.color === '#FF4D6A' && fill.alpha === 0.25));
  for (const color of ['#FF5C6C', '#F5B942', '#4ADE80']) {
    assert.ok(fills.some(fill => fill.color === color && fill.rect));
  }
  for (const color of ['#070A10', '#F5B942', '#FF4D6A']) {
    assert.ok(strokes.some(stroke => stroke.color === color));
  }
});

test('微标牌按优先级去重，三枚拥挤边缘标签全部留在棋盘内且互不遮挡', () => {
  const { renderer, labels, fills } = canvasHarness();
  const events = [
    { type: 'STARVE', unit_id: 1, x: 8, y: 2 },
    { type: 'REPRODUCE', faction: 0, x: 13, y: 0 },
    { type: 'ATTACK', attacker_id: 3, damage: 28, x: 14, y: 0 },
    { type: 'ATTACK', attacker_id: 4, damage: 12, x: 15, y: 0 },
    { type: 'BROADCAST', faction: 0, signal_type: 'HELP', x: 15, y: 1 },
    { type: 'KILL', victim_id: 7, x: 15, y: 0 },
  ];
  const match = replay([frame(0, [], events)]);
  renderer.draw(match, 0, null);
  const tags = labels.filter(tag => !/^\d+$/.test(tag.value));
  assert.deepEqual(tags.map(tag => tag.value), ['击杀 #7', '求援', '交火 -28']);
  const boxes = fills.filter(fill => fill.color === '#0B0E14' && fill.rect).map(fill => fill.rect);
  assert.equal(boxes.length, 3);
  for (const [i, [x, y, w, h]] of boxes.entries()) {
    assert.ok(x >= 0 && x + w <= renderer.board.width && y >= 0 && y + h <= renderer.board.height);
    assert.ok(tags[i].x >= x && tags[i].x < x + w && tags[i].y >= y && tags[i].y < y + h);
    for (const [otherX, otherY, otherW, otherH] of boxes.slice(i + 1)) {
      assert.ok(x + w <= otherX || otherX + otherW <= x || y + h <= otherY || otherY + otherH <= y);
    }
  }
  labels.length = 0;
  renderer.draw(match, 0, null, { events: false });
  assert.ok(labels.every(tag => /^\d+$/.test(tag.value)));
});

test('指针锚点守恒，极限倍率与拖动边界，离屏定位与复位', () => {
  const viewport = {x:29, y:23, width:480, height:320};
  const base = {x:109, y:23, width:320, height:320, cell:10};
  const scaled = zoomAt(home(), 2.5, 200, 130, viewport, base);
  for (const [origin, pan, pixel] of [[base.x,scaled.panX,200],[base.y,scaled.panY,130]])
    assert.equal((pixel-origin-pan) / (scaled.scale*base.cell), (pixel-origin) / base.cell);
  const edge = clamp({scale:20, panX:99999, panY:-99999}, viewport, base);
  assert.equal(edge.scale,6);
  assert.equal(base.x+edge.panX, viewport.x+viewport.width/2);
  assert.equal(base.y+edge.panY+base.height*6, viewport.y+viewport.height/2);
  const focused = focusCell(edge, 31, 0, viewport, base);
  assert.equal(base.x+focused.panX+31.5*60, viewport.x+viewport.width/2);
  assert.equal(base.y+focused.panY+.5*60, viewport.y+viewport.height/2);
  assert.deepEqual(focusCell(focused,31,0,viewport,base),focused);
  assert.deepEqual(zoomAt(focused,.1,0,0,viewport,base),home());
});

test('小格显示阵营外晕，放大平移后恢复能量条并排除标尺上的格子', () => {
  const {renderer, bounds, fills} = canvasHarness();
  const match = replay([frame(0,[unit(51,64,8)])],128,16);
  renderer.draw(match,0,null);
  const halo = fills.find(f => f.color === getFactionStyle(4).soft);
  assert(halo.path.some(p => p[0] === 'A' && p[3] > 3.2));
  assert(!fills.some(f => f.color === '#F5B942' && f.rect));
  const {baseBoard:base,viewport} = renderer;
  renderer.camera = zoomAt(home(),3,base.x+64*base.cell,base.y+8*base.cell,viewport,base);
  renderer.camera.panX -= 32;
  renderer.camera.panY += 17;
  renderer.draw(match,0,null);
  const b = renderer.board;
  const x = bounds.left+b.x+64.5*b.cell, y = bounds.top+b.y+8.5*b.cell;
  assert.deepEqual(renderer.cellAt(x,y),{x:64,y:8});
  assert.equal(renderer.hitTest(x,y),51);
  assert.equal(renderer.cellAt(bounds.left+viewport.x-1,y),null);
  assert(fills.some(f => f.color === '#F5B942' && f.rect));
});
