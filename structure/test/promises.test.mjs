import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './fixtures.mjs';
import { promisesIn } from '../promises.mjs';
import { api, map } from '../view/state.mjs';

const said = (file, text) => promisesIn(file, text).map(({ promise, line }) => [promise, line]);

test('a promise is the title of a test that does something, in JavaScript and TypeScript', () => {
  assert.deepEqual(said('a.test.ts', [
    `test('promise: one', () => { check(); });`,
    `describe('x', () => { it("promise:  two  ", async () => check()); });`,
    `test('promise: three', { timeout: 5 }, function () { check(); });`,
    `// test('promise: commented', () => { check(); });`,
    `/*`, `test('promise: blocked', () => { check(); });`, `*/`,
    `const text = "test('promise: quoted', () => { check(); })";`,
    `test.skip('promise: skipped', () => { check(); });`,
    `test('promise: empty', () => {});`, `test('promise: bodiless');`, `test('promise:', () => { check(); });`, `test('no promise: here', () => { check(); });`,
  ].join('\n')), [['one', 1], ['two', 2], ['three', 3]]);
});

test('a promise in Rust is the comment above a test', () => {
  assert.deepEqual(said('src/lib.rs', `mod tests {
    // promise: one
    #[test]
    fn a() {
        check();
    }
    /// promise: two
    // why
    #[should_panic]
    #[tokio::test]
    async fn b() {
        check();
    }
    // promise: no test
    fn c() {
    }
    /*
    // promise: blocked
    #[test]
    fn d() {
    }
    */
}
`), [['one', 2], ['two', 7]]);
});

test('agents read a piece\'s promises from the map', t => {
  const { result, table } = fixture(t, { 'packages/a/test/a.test.mjs': `test('promise: a keeps order', () => { check(); });\n` });
  const promise = { file: 'packages/a/test/a.test.mjs', promise: 'a keeps order', line: 1 };
  assert.deepEqual(result.promises, [{ ...promise, from: 'a' }]);
  assert.deepEqual(api(table, result, 'a').promises, [promise]);
  assert.deepEqual(map(table, result).stations.map(({ name, promises }) => [name, promises]), [['a', 1], ['b', 0]]);
});
