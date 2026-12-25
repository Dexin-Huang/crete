import assert from 'node:assert/strict';
import { test } from 'node:test';
import { draft } from '../draft.mjs';
import { gapsOf } from '../gaps.mjs';
import { api } from '../view/state.mjs';
import { scan } from '../scan.mjs';
import { fixture } from './fixtures.mjs';

const python = change => table => { for (const row of Object.values(table.pieces)) { row.readers = ['node', 'python']; row.imports.runtime = ['*']; row.launches = ['*']; } change?.(table); };
const read = (t, files, change) => fixture(t, files, python(change));
const edges = ({ result }, file) => result.edges.filter(edge => edge.file === file).map(({ kind, target, detail }) => [kind, target, detail].filter(Boolean).join(' '));

test('Python imports are found from the file, its package, sys.path and each project, and nothing else is guessed', t => {
  const world = read(t, {
    'packages/a/pyproject.toml': '[project]\nname = "a"\n', 'packages/a/src/geo/__init__.py': '', 'packages/a/src/geo/grid.py': 'from . import water\nfrom .water import flow\nfrom ..geo import grid\nimport random\n',
    'packages/a/src/geo/water.py': '', 'packages/a/src/geo/random.py': '',
    'packages/b/main.py': 'import os, numpy as np, os.path\nimport geo.grid as g\nfrom geo import (\n    water,  # rain\n    grid as other,\n)\nimport helper\ntry:\n    import tomllib\nexcept ImportError:\n    import tomli.parser\n',
    'packages/b/helper.py': '', 'packages/b/numpy/notes.txt': 'not a module',
    'packages/b/scripts/run.py': "import sys\nfrom pathlib import Path\nHERE = Path(__file__).resolve()\nfor folder in (str(HERE.parents[1] / 'lib'), HERE.parent.joinpath('more')):\n    sys.path.insert(0, folder)\nimport tool, extra\n",
    'packages/b/README.md': 'Run `main.py`, then `run.py`.\n',
    'packages/b/lib/tool.py': '', 'packages/b/scripts/more/extra.py': 'import tool\n', 'packages/b/lost.py': 'from geo import missing_name\nimport geo.absent\nimport sys\nsys.path.append(sys.argv[1])\n',
  });
  assert.deepEqual(edges(world, 'packages/a/src/geo/grid.py'), []);
  assert.deepEqual(edges(world, 'packages/b/main.py'), ['external numpy', 'import a packages/a/src/geo/grid.py', 'import a packages/a/src/geo/water.py', 'external tomli']);
  assert.deepEqual(edges(world, 'packages/b/scripts/run.py'), []);
  assert.deepEqual(edges(world, 'packages/b/lost.py'), ['import a packages/a/src/geo/__init__.py', 'untracked packages/a/src/geo/absent.py import', 'computed sys.path.append(sys.argv[1])']);
  const loose = world.result.loose();
  for (const used of ['packages/b/helper.py', 'packages/b/lib/tool.py', 'packages/b/scripts/more/extra.py']) assert.ok(!loose.includes(used), used);
});

test('programs Python starts are named, scripts of the repository are launches, and what only running decides is computed', t => {
  const world = read(t, {
    'packages/a/work.py': '', 'packages/a/step.mjs': '', 'packages/a/go.sh': '',
    'packages/b/main.py': [
      'import subprocess as sp, sys, os', 'from subprocess import run', 'from os.path import join, dirname, abspath', "ROOT = dirname(dirname(dirname(abspath(__file__))))", "TSX = join(ROOT, 'node_modules/.bin/tsx')",
      "cmd = ['ffmpeg', '-y']", 'cmd += extra', 'run(cmd)', "sp.Popen([sys.executable, '-u', join(ROOT, 'packages/a/work.py')])", "sp.check_output(['node', 'packages/a/step.mjs'], text=True)",
      "run([TSX, 'x.ts'])", "run('git status && ls -l | wc', shell=True)", "os.system('make all')", "run([f'{ROOT}/packages/a/go.sh'])", 'run(sys.argv[1:])', "run([join(ROOT, 'target/release/kernel')])", "sp.run([sys.executable, '-c', 'pass'])", 'run_later(cmd)',
    ].join('\n') + '\n',
  });
  assert.deepEqual(edges(world, 'packages/b/main.py'), ['external-program ffmpeg', 'external-program python', 'launch a packages/a/work.py', 'external-program node', 'launch a packages/a/step.mjs', 'external-program tsx', "computed run([TSX, 'x.ts'])",
    'external-program git', 'external-program ls', 'external-program wc', 'external-program make', "computed run([f'{ROOT}/packages/a/go.sh'])", 'computed run(sys.argv[1:])', "computed run([join(ROOT, 'target/release/kernel')])"]);
});

test('syntax the grammar lacks is read all the same, and what it cannot read is said', t => {
  const forms = 'import contextlib\ndef hold():\n    with load() as (a, b):\n        lo, hi = 0., 4.\n        yield\nfor at, *rest in rows:\n    pass\nkept = [r for a, *r in rows]\nimport late\n';
  const world = read(t, { 'packages/a/README.md': 'Run `forms.py`.\n', 'packages/a/forms.py': forms, 'packages/a/late.py': '', 'packages/b/broken.py': 'import numpy\n\ndef (:\n' });
  assert.deepEqual(edges(world, 'packages/a/forms.py'), []);
  assert.ok(!world.result.loose().includes('packages/a/late.py'));
  assert.deepEqual(edges(world, 'packages/b/broken.py'), ['external numpy', 'computed line 3: syntax the reader does not know']);
});

test('a part\'s Python functions are its API, and its SQL makes its database', t => {
  const { table, result } = read(t, { 'packages/a/store.py': `"""Keeps orders."""
SCHEMA = """CREATE TABLE orders (id TEXT PRIMARY KEY)"""

def add(order: dict, *, now: int = 0) -> str:
    """Keep one order. Twice is an error.

    More."""
    return f"INSERT INTO orders VALUES ({order})"

def _hidden(): pass

class Store:
    @property
    def size(self): return 0
    async def close(self) -> None:
        "Let go."
    def _own(self): pass
` });
  assert.deepEqual(api(table, result, 'a').functions.map(({ fn, signature, says }) => [fn, signature, says]), [
    ['add', '(order: dict, *, now: int = 0) → str', 'Keep one order.'], ['Store.size', '(self)', undefined], ['Store.close', '(self) → None', 'Let go.'],
  ]);
  assert.deepEqual(result.databases.a, { orders: { id: 'TEXT PRIMARY KEY' } });
});

test('Python stays unread until its part names the reader, so a project that upgrades is not refused; draft names it', t => {
  const files = { 'packages/a/tool.py': 'import nowhere_known\n', 'packages/b/pyproject.toml': '[project]\nname = "b-tools"\n', 'packages/b/main.py': 'print(1)\n' };
  const old = fixture(t, files, table => { table.pieces.b.readers = ['node', 'python']; });
  assert.deepEqual(old.result.problems, []);
  assert.deepEqual(gapsOf(old.table, old.result).filter(({ where }) => where.endsWith('.py')).map(({ kind, where }) => [kind, where]).filter(([kind]) => kind === 'unread'), []);
  assert.ok(old.result.outsideCoverage.includes('packages/a/tool.py') && !old.result.outsideCoverage.includes('packages/b/main.py'));
  const drafted = draft(old.dir);
  assert.deepEqual(drafted.pieces['b-tools'].paths, ['packages/b/**']);
  assert.ok(drafted.pieces['b-tools'].readers.includes('python'));
  assert.deepEqual(scan(old.dir, drafted).edges.filter(({ file }) => file.endsWith('tool.py')).map(({ kind, target }) => [kind, target]), [['external', 'nowhere_known']]);
});
