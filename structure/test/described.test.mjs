import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { outdated } from '../described.mjs';
import { scan } from '../scan.mjs';
import { validateTable } from '../schema.mjs';
import { brief } from '../view/brief.mjs';
import { page } from '../view/state.mjs';
import { fixture } from './fixtures.mjs';

const functions = (...names) => names.map(name => `export function ${name}(): void {}\n`).join('');

// A project whose part `a` has a sentence, with every step committed a minute after the one before.
function project(t) {
  const { dir, table } = fixture(t, { 'packages/a/index.ts': functions('one', 'two', 'three', 'four') }, table => { table.pieces.a.does = 'counts things'; });
  let minute = 0;
  const commit = message => {
    writeFileSync(join(dir, 'structure.json'), JSON.stringify(table));
    const env = { ...process.env, GIT_COMMITTER_DATE: `2026-01-01T00:${String(minute++).padStart(2, '0')}:00Z` };
    for (const args of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', message]]) {
      const done = spawnSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' });
      assert.equal(done.status, 0, done.stderr);
    }
  };
  commit('start');
  const write = (...names) => writeFileSync(join(dir, 'packages/a/index.ts'), functions(...names));
  const addTests = (...names) => writeFileSync(join(dir, 'packages/a/helpers.test.ts'), functions(...names));
  return { table, commit, write, addTests, found: () => outdated(dir, table, scan(dir, table)) };
}

test('a description is to be reread once many of its part\'s functions changed, until it is reworded', t => {
  const { table, commit, write, found } = project(t);
  assert.deepEqual(found(), []);
  write('one', 'two', 'three', 'four', 'five', 'six');
  commit('two more');
  assert.deepEqual(found(), []);
  write('one', 'two', 'three', 'five', 'six', 'seven', 'eight');
  commit('five came or went since it was written');
  const [item, ...rest] = found();
  assert.deepEqual(rest, []);
  assert.deepEqual([item.part, item.does, item.added, item.gone, item.links], ['a', 'counts things', ['eight', 'five', 'seven', 'six'], ['four'], []]);
  table.pieces.a.does = 'counts and lists things';
  assert.deepEqual(found(), [], 'a sentence not committed yet is being written now');
  commit('reworded');
  assert.deepEqual(found(), []);
});

test('tests that come or go say nothing of what a part does', t => {
  const { commit, addTests, found } = project(t);
  addTests('t1', 't2', 't3', 't4', 't5', 't6');
  commit('tests');
  assert.deepEqual(found(), []);
});

test('one changed connection is enough, and `Described: <part>` in a commit says the sentence still holds', t => {
  const { table, commit, found } = project(t);
  table.artifacts.extra = { meaning: 'extra', contract: 'contracts/flow.md' };
  table.inputs.push('extra');
  table.pieces.a.consumes.push('extra');
  commit('a takes more');
  assert.deepEqual(found().map(({ part, links }) => [part, links]), [['a', ['now takes extra']]]);
  commit('read again\n\nDescribed: a');
  assert.deepEqual(found(), []);
  table.pieces.a.consumes.pop();
  table.pieces.b.consumes.push('extra');
  commit('a takes less');
  assert.deepEqual(found().map(({ part, links }) => [part, links]), [['a', ['no longer takes extra']]]);
});

test('a folder\'s line shows on its box, its page and the brief, and must name a folder that holds parts', t => {
  const { dir, table, result } = fixture(t, {}, table => { table.folders = { '.': 'a small counter', packages: 'the counter\'s two halves' }; });
  assert.deepEqual(result.problems, []);
  const top = page(table, result, '.');
  assert.equal(top.about, 'a small counter');
  assert.equal(top.boxes.find(box => box.folder === 'packages').does, 'the counter\'s two halves');
  assert.equal(page(table, result, 'packages').about, 'the counter\'s two halves');
  const text = brief(dir, table, result, []);
  assert.match(text, /^a small counter\n/);
  assert.match(text, /\nFolders:\n- packages\/: the counter's two halves\n/);
  assert.deepEqual(validateTable({ ...table, folders: { gone: 'was here' } }), ['folders.gone: no part is inside this folder']);
  assert.deepEqual(validateTable({ ...table, folders: { packages: '' } }), ['folders.packages: expected one line saying what the folder is']);
});
