import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {arenaPackage,readArenaPackage,encodeMatch,decodeMatch,DEFAULT_RULES_PARAMS,PRESETS} from '../src/share_gif.js';
import {matchArgs} from '../src/wasm_client.js';
import createArena from '../wasm/arena_sim.js';

const base = new URL('../../contracts/examples/', import.meta.url);
const exe = fileURLToPath(new URL('../../engine/build/arena_sim' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url));
const wasmBinary = readFileSync(new URL('../wasm/arena_sim.wasm', import.meta.url));
const wasm = await createArena({ wasmBinary });
const call = wasm.callArena;
const paths = ['miner_coop.json', 'raider_aggro.json', 'nomad_scout.json', 'v2/sentinel_fsm.json']
    .map(path => fileURLToPath(new URL(path, base)));
const genes = paths.map(path => JSON.parse(readFileSync(path, 'utf8')));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('strategy validation and lossless migration', () => {
    for (const gene of genes) assert.equal(call('validate', JSON.stringify(gene)), true);
    const gene = structuredClone(genes[0]);
    gene.rules[0].conditions = Array(8).fill({ metric: 'HEARD_ENEMY_SIGNAL_RICH_ORE', op: 'GTE', value: 0 });
    const packed = structuredClone(gene);
    packed.schema_version = '2.0.0';
    packed.rules = Array.from({length: 32}, (_, i) => ({...gene.rules[0], id: 'rule_' + i,
        condition_groups: Array.from({length: 4}, () => gene.rules[0].conditions)}));
    assert.ok(Buffer.byteLength(JSON.stringify(packed)) > 65536);
    assert.equal(call('validate', JSON.stringify(packed)), true);
    for (const token of ['9007199254740993', '1e309']) {
        const large = JSON.stringify(gene).replace(/"generation":\d+/, '"generation":' + token);
        assert.throws(() => call('migrate', large), /migrateText/);
        const migratedText = call('migrateText', large);
        assert.ok(migratedText.includes('"generation":' + token + ','));
        assert.equal(call('validate', migratedText), true);
    }
    const migrated = call('migrate', JSON.stringify(gene));
    assert.deepEqual(migrated.rules[0].condition_groups, [gene.rules[0].conditions]);
    assert.equal(call('validate', JSON.stringify(migrated)), true);
    migrated.rules[0].condition_groups[0].push(gene.rules[0].conditions[0]);
    assert.throws(() => call('validate', JSON.stringify(migrated)));
    gene.rules[0].set_state = 0;
    assert.throws(() => call('validate', JSON.stringify(gene)), /2.0.0/);
});


for (const [name, rules_params] of Object.entries(PRESETS)) {
    test(name + ' 对战包和分享链接往返后用真实 WASM 完赛', async () => {
        const match = {seed:'42', rules_params, factions:genes.slice(0, 2)};
        const fromPackage = readArenaPackage(arenaPackage(match));
        assert.deepEqual(fromPackage, match);
        const fromLink = await decodeMatch(await encodeMatch(fromPackage));
        assert.deepEqual(fromLink, match);
        const result = call('match', ...matchArgs(fromLink));
        const lines = result.replay.trimEnd().split('\n');
        const header = JSON.parse(lines[0]), summary = JSON.parse(result.summary);
        assert.deepEqual(header.rules_params, {...DEFAULT_RULES_PARAMS, ...rules_params});
        assert.deepEqual(JSON.parse(lines.at(-1)), summary);
        assert.equal(summary.total_ticks, lines.length - 2);
        assert(summary.total_ticks > 0 && summary.total_ticks <= header.rules_params.max_ticks);
        if (name === '大军团混战') {
            assert.equal(header.rules_params.map_width, 64);
            assert.equal(header.rules_params.map_height, 64);
            const first = JSON.parse(lines[1]);
            assert.equal(first.tick, 0);
            assert.deepEqual([0, 1].map(i => first.units.filter(u => u.faction === i).length), [20, 20]);
        }
    });
}

test('native and WASM have identical replay and summary bytes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'arena-wasm-'));
    try {
        const seeds = ['0','42','9007199254740993','18446744073709551615','1','2','3','4','5','17','99','9007199254740992'];
        for (const [i, seed] of seeds.entries()) {
            const slots = i % 2 ? [3,0,2] : [0,1];
            const config = {
                schema_version: '1.0.0', seed: 0,
                factions: slots.map(slot => ({ strategy_path: paths[slot] })),
                rules_params: { map_width: 16 + i, max_ticks: 12 + i }
            };
            const geneText = JSON.stringify(slots.map(slot => genes[slot]));
            const cfg = JSON.stringify(config);
            const result = call('match', cfg, geneText, seed);
            writeFileSync(join(dir,'cfg.json'), cfg);
            const p = spawnSync(exe, ['--config', join(dir,'cfg.json'), '--seed', seed, '--replay-out', join(dir,'replay'), '--summary-out', join(dir,'summary')]);
            assert.equal(p.status, 0, String(p.stderr));
            for (const name of ['replay','summary']) {
                const expected = readFileSync(join(dir,name));
                assert.deepEqual(Buffer.from(result[name]), expected, name + ' seed ' + seed);
            }
            assert.equal(call('batch', cfg, geneText, JSON.stringify([seed]))[0], result.summary);
            console.log('seed=%s replay=%s summary=%s', seed, digest(result.replay), digest(result.summary));
        }
    } finally {
        rmSync(dir,{recursive:true,force:true});
    }
});
