import test from 'node:test';
import assert from 'node:assert/strict';
import { ArenaRenderer } from '../src/renderer.js';

function canvasHarness() {
  const bounds = { left: 120, top: 24, width: 540, height: 380 };
  const strokes = [];
  let path = [];
  const ctx = {
    beginPath() { path = []; },
    moveTo(...p) { path.push(['M', ...p]); },
    lineTo(...p) { path.push(['L', ...p]); },
    closePath() { path.push(['Z']); },
    stroke() { strokes.push({ color: this.strokeStyle, path: path.slice() }); },
    fill() {}, fillRect() {}, arc() {}, rect() {}, clip() {}, fillText() {},
    save() {}, restore() {}, translate() {}, setTransform() {}, setLineDash() {},
    quadraticCurveTo() {},
  };
  const canvas = { getContext: () => ctx, getBoundingClientRect: () => bounds };
  return { bounds, strokes, canvas, renderer: new ArenaRenderer(canvas) };
}

const unit = (id, x, y) => ({ id, x, y, action: 'IDLE', faction: 4, energy: 30 });
const frame = (tick, units, events = [], signals = []) =>
  ({ tick, units, events, signals, resources: [] });

function replay(frames, columns = 16, rows = 16) {
  return {
    header: {
      factions: [{ faction_index: 4, color_hint: '#fcf6bb' }],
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
    { type: 'ATTACK', attacker_id: 5, target_id: 7, x: 5, y: 4 },
    { type: 'KILL', victim_id: 5, x: 4, y: 4 },
  ];
  const match = replay([frame(0, [], events)]);
  renderer.draw(match, 0, null);
  const c = renderer.board.cell;
  const attack = strokes.find(stroke => stroke.color === '#ffb075');
  assert.deepEqual(attack.path.slice(0, 2), [['M', 4.5 * c, 4.5 * c], ['L', 5.5 * c, 4.5 * c]]);
  strokes.length = 0;
  renderer.draw(match, 0, null, { events: false });
  assert.equal(strokes.some(stroke => stroke.color === '#ffb075'), false);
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
