import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyFileSync, mkdirSync, rmSync, symlinkSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { generate, evaluate } from './rust.mjs';
import { workspace, minimize } from './core.mjs';
function sample(source) {
  const value = generate(7, 1);
  value.files['app/src/lib.rs'] = source.replaceAll(/\bdep\b/g, value.shapes[2]);
  value.files['app/Cargo.toml'] = value.files['app/Cargo.toml'].replace(/edition = "\d+"/, 'edition = "2021"');
  return value;
}
test('compiler removal distinguishes a used dependency from a declaration', async () => {
  const used = await evaluate(sample('pub use dep::Value;'));
  assert.equal(used.verdict, 'agree', JSON.stringify(used));
  assert.ok(used.actual.some(edge => edge.key === 'dependency:dep'));
  assert.equal(used.checks.length, 3);
  const unused = await evaluate(sample('pub const VALUE: u8 = 1;'));
  assert.equal(unused.verdict, 'false-finding', JSON.stringify(unused));
  assert.deepEqual(unused.actual, []);
  assert.ok(unused.extra.includes('app/manifest/edges\tdeclared-use:dep'));
});
test('compiler failures before removal are discarded', async () => {
  assert.equal((await evaluate(sample('this is not Rust'))).verdict, 'discarded');
});
test('planted Rust source omission is caught despite the correct Cargo declaration', async () => {
  const root = workspace({});
  try {
    mkdirSync(join(root, 'readers'));
    for (const file of ['rust.mjs', 'rust-parse.mjs', 'rust-pins.mjs', 'says.mjs']) copyFileSync(new URL('../readers/' + file, import.meta.url), join(root, 'readers', file));
    symlinkSync(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(root, 'node_modules'), 'dir');
    const patch = spawnSync('git', ['apply', '--recount', fileURLToPath(new URL('./planted-rust.patch', import.meta.url))], { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    assert.equal(patch.status, 0, patch.stderr);
    const reader = (await import(pathToFileURL(join(root, 'readers/rust.mjs')).href)).default;
    const input = sample('pub use dep::Value;\npub const UNUSED: u8 = 1;\n');
    const check = value => evaluate(value, reader);
    assert.equal((await check(input)).verdict, 'silent-miss');
    const reduced = await minimize(input, check, { kind: 'silent', key: 'app/source/edges\tdependency:dep' });
    assert.equal(reduced.result.verdict, 'silent-miss');
    assert.ok(!reduced.sample.files['app/src/lib.rs'].includes('UNUSED'));
    const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./run.mjs', import.meta.url)), '--reader', 'rust', '--seed', '7', '--cases', '2', '--reader-path', join(root, 'readers/rust.mjs'), '--output', join(root, 'proof'), '--max-load', 'Infinity'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, ...(process.env.RUSTUP_HOME ? { RUSTUP_HOME: process.env.RUSTUP_HOME } : {}), TMPDIR: root } });
    assert.equal(cli.status, 1, cli.stdout + cli.stderr);
    const report = JSON.parse(readFileSync(join(root, 'proof/rust-7-2.json'), 'utf8'));
    assert.ok(report.counts['silent-miss'] > 0);
    assert.ok(report.fixtures > 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('manifest uncertainty cannot conceal a missing source dependency', async () => {
  const reader = { setup() {}, edges(file) { return file.endsWith('Cargo.toml') ? [{ kind: 'computed', to: 'unknown declaration' }] : []; } };
  const result = await evaluate(sample('pub use dep::Value;'), reader);
  assert.equal(result.verdict, 'silent-miss');
  assert.deepEqual(result.silent, ['app/source/edges\tdependency:dep']);
});
