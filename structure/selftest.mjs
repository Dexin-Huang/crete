import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan } from './scan.mjs';
import { checkDiagram, diagramBlock } from './draw.mjs';

export function diagnose(problems, expected) {
  return expected.every(pattern => problems.some(problem => pattern.test(problem))) &&
    problems.every(problem => expected.some(pattern => pattern.test(problem)));
}

export function selftest() {
  const cases = [];
  const directory = mkdtempSync(join(tmpdir(), 'structure-selftest-'));
  function run(rule, name, change = () => {}, expected = []) {
    const root = join(directory, String(cases.length));
    mkdirSync(root);
    const put = (file, text) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); };
    const git = (...args) => {
      const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
      if (result.status !== 0) throw new Error(`selftest git ${args[0]}: ${result.stderr || result.error?.message}`);
    };
    const piece = (path, consumes, produces) => ({ paths: [path + '/**'], kind: 'runtime', consumes, produces, readers: ['node'], imports: { runtime: [], test: [] }, launches: [], external: { runtime: [], test: [] } });
    const table = {
      version: 1, pieceRoots: ['pieces/*'], testPaths: ['**/*.test.mjs'], contractRoots: ['contracts/**'],
      artifacts: Object.fromEntries(['input', 'middle', 'output', 'spare'].map(name => [name, { meaning: name, contract: 'contracts/flow.md' }])),
      inputs: ['input'], deliverables: ['output'], exceptions: [],
      pieces: { a: piece('pieces/a', ['input'], ['middle']), b: piece('pieces/b', ['middle'], ['output']),
        guard: { ...piece('checks', [], []), kind: 'check', guards: ['a'], command: 'node --test' } },
    };
    for (const folder of ['pieces/a', 'pieces/b', 'checks']) { put(folder + '/index.mjs', ''); put(folder + '/keep.txt', 'fixture'); }
    put('contracts/flow.md', 'Fixture contract.');
    git('init', '-q');
    git('add', '--', '.');
    const clean = scan(root, table);
    if (clean.problems.length) throw new Error(`selftest baseline ${name}: ${clean.problems.join('; ')}`);
    const document = diagramBlock(table, clean);
    const diagnostic = change({ table, root, put, git, document });
    const problems = diagnostic ?? scan(root, table).problems;
    cases.push({ rule, name, passed: diagnose(problems, expected), problems });
  }
  const computed = { file: 'pieces/a/index.mjs', phase: 'runtime', kind: 'computed', target: 'import(name)', detail: '', reason: 'Fixture dynamic seam.' };
  try {
    run('clean', 'baseline');
    run('schema', 'unknown field', ({ table }) => { table.pieces.a.when = 'manual'; }, [/unknown field when/]);
    run('version', 'unsupported major', ({ table }) => { table.version = 2; }, [/version: unsupported/]);
    run('version', 'integer required', ({ table }) => { table.version = '1'; }, [/version: expected/]);
    run('ownership', 'unowned code', ({ put, git }) => { put('lost.mjs', ''); git('add', '--', 'lost.mjs'); }, [/lost.mjs: expected one owner/]);
    run('tracked scope', 'untracked code and symlinks ignored', ({ put, root }) => {
      put('lost.mjs', "import 'forbidden';"); symlinkSync(join(root, 'pieces/b'), join(root, 'untracked-link'));
    });
    run('tracked scope', 'tracked working edits checked', ({ put }) => { put('pieces/a/index.mjs', "import 'forbidden';"); }, [/external -> forbidden/]);
    run('tracked scope', 'missing tracked file', ({ root }) => { rmSync(join(root, 'pieces/a/index.mjs')); }, [/tracked file missing/]);
    run('symlinks', 'indexed symlink', ({ root, git }) => {
      symlinkSync(join(root, 'pieces/b/index.mjs'), join(root, 'pieces/a/link.mjs')); git('add', '--', 'pieces/a/link.mjs');
    }, [/repository symlink forbidden/]);
    run('symlinks', 'tracked file replaced by symlink', ({ root }) => {
      rmSync(join(root, 'pieces/a/index.mjs')); symlinkSync(join(root, 'pieces/b/index.mjs'), join(root, 'pieces/a/index.mjs'));
    }, [/repository symlink forbidden/]);
    run('missing rows', 'indexed directory needs a row', ({ put, git }) => { put('pieces/new/readme.md', 'new'); git('add', '--', 'pieces/new/readme.md'); }, [/piece has no row: pieces\/new/]);
    for (const [kind, source, expected] of [
      ['import', "import '../b/index.mjs';", /import -> b/],
      ['launch', "spawn('node', ['../b/index.mjs']);", /launch -> b/],
      ['external', "import 'forbidden';", /external -> forbidden/],
      ['computed', 'import(name)', /computed -> import\(name\)/],
      ['invalid', "import 'node:not-a-builtin';", /invalid -> node:not-a-builtin/],
      ['unowned-import', "import '../../../outside.mjs';", /unowned-import ->/],
    ]) run('dependencies', kind, ({ put }) => { put('pieces/a/index.mjs', source); }, [expected]);
    run('dependencies', 'relative import restriction', ({ table, put }) => {
      table.pieces.a.imports.runtime = ['b']; table.pieces.a.node = { noCrossPieceRelativeImports: true }; put('pieces/a/index.mjs', "import '../b/index.mjs';");
    }, [/relative-import -> b/]);
    run('dependencies', 'package subpath restriction', ({ table, put }) => {
      table.pieces.b.node = { names: ['@fixture/b'] }; table.pieces.a.node = { exactPackageImports: true }; table.pieces.a.imports.runtime = ['b']; put('pieces/a/index.mjs', "import '@fixture/b/private';");
    }, [/package-subpath -> b/]);
    run('phases', 'test permission cannot grant runtime imports', ({ table, put }) => {
      table.pieces.a.imports.test = ['b']; put('pieces/a/index.mjs', "import '../b/index.mjs';");
    }, [/\(runtime\): import -> b/]);
    run('phases', 'runtime permission cannot grant test imports', ({ table, put, git }) => {
      table.pieces.a.imports.runtime = ['b']; put('pieces/a/check.test.mjs', "import '../b/index.mjs';"); git('add', '--', 'pieces/a/check.test.mjs');
    }, [/\(test\): import -> b/]);
    run('phases', 'dev dependencies use test policy', ({ table, put, git }) => {
      table.pieces.a.external.runtime = ['example']; put('pieces/a/package.json', JSON.stringify({ devDependencies: { example: '1' } })); git('add', '--', 'pieces/a/package.json');
    }, [/\(test\): external -> example/]);
    run('closed flows', 'consumed artifact has no producer', ({ table }) => { table.pieces.a.consumes.push('spare'); }, [/consumes spare, but nobody produces/]);
    run('closed flows', 'produced artifact has no consumer', ({ table }) => { table.pieces.a.produces.push('spare'); }, [/produces spare, but nobody consumes/]);
    run('closed flows', 'unused input', ({ table }) => { table.inputs.push('spare'); }, [/input spare: nobody consumes/]);
    run('closed flows', 'unproduced deliverable', ({ table }) => { table.deliverables.push('spare'); }, [/deliverable spare: nobody produces/]);
    for (const input of [false, true]) run('runtime liveness', input ? 'no delivery path' : 'no input path', ({ table, put, git }) => {
      table.pieces.idle = { ...table.pieces.a, paths: ['pieces/idle/**'], consumes: input ? ['input'] : [], produces: [] };
      put('pieces/idle/index.mjs', ''); git('add', '--', 'pieces/idle/index.mjs');
    }, [input ? /dead station idle: no path to a deliverable/ : /dead station idle: no path from an input/]);
    run('guard validation', 'unknown target', ({ table }) => { table.pieces.guard.guards = ['missing']; }, [/unknown guarded piece missing/]);
    run('guard validation', 'check cannot guard a check', ({ table }) => { table.pieces.guard.guards = ['guard']; }, [/cannot guard check-kind piece/]);
    run('guard validation', 'missing command', ({ table }) => { delete table.pieces.guard.command; }, [/guard.command: expected/]);
    run('guard liveness', 'no guards', ({ table }) => { table.pieces.guard.guards = []; }, [/dead station guard/]);
    run('exceptions', 'exact exception exercised', ({ table, put }) => { put('pieces/a/index.mjs', 'import(name)'); table.exceptions = [computed]; });
    run('exceptions', 'stale exception', ({ table }) => { table.exceptions = [computed]; }, [/stale or invalid exception/]);
    run('exceptions', 'near match cannot excuse an edge', ({ table, put }) => {
      put('pieces/a/index.mjs', 'import(other)'); table.exceptions = [computed];
    }, [/computed -> import\(other\)/, /stale or invalid exception/]);
    run('exceptions', 'dead exception exercised', ({ table }) => {
      table.pieces.guard.guards = []; table.exceptions = [{ kind: 'dead-station', piece: 'guard', reason: 'Parked fixture.' }];
    });
    run('reader coverage', 'unknown reader', ({ table }) => { table.pieces.a.readers.push('missing'); }, [/unknown reader missing/]);
    run('reader coverage', 'supported file without assigned reader', ({ table }) => { table.pieces.a.readers = []; }, [/pieces\/a\/index.mjs: no assigned reader/]);
    run('reader coverage', 'unsupported language reported', ({ table, root, put, git }) => {
      put('pieces/a/native.py', ''); git('add', '--', 'pieces/a/native.py');
      const inventory = scan(root, table);
      if (!inventory.outsideCoverage.includes('pieces/a/native.py')) return ['unsupported language was reported as checked'];
      return inventory.problems;
    });
    run('diagram drift', 'fresh document', ({ table, root, document }) => {
      const problem = checkDiagram(document, table, scan(root, table)); return problem ? [problem] : [];
    });
    run('diagram drift', 'stale document', ({ table, root, document }) => [checkDiagram(document.replace('folder0', 'stale'), table, scan(root, table))], [/diagram is out of date/]);
    run('diagram drift', 'missing markers', ({ table, root }) => [checkDiagram('', table, scan(root, table))], [/exactly one ordered pair/]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  return { cases, passed: cases.filter(item => item.passed).length, failed: cases.filter(item => !item.passed).length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.slice(2).some(arg => arg !== '--json')) throw new Error('usage: selftest.mjs [--json]');
    const result = selftest();
    if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
    else {
      for (const item of result.cases.filter(item => !item.passed)) console.error(`${item.rule}: ${item.name}: ${item.problems.join('; ')}`);
      console.log(`Selftest: ${result.passed} passed, ${result.failed} failed`);
    }
    process.exitCode = result.failed ? 1 : 0;
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
