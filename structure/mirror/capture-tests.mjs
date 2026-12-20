import { registerHooks } from 'node:module';

// MIRROR_CAPTURE=<jsonl> node --import ./structure/mirror/capture-tests.mjs --test --test-concurrency=1 structure/test/*.test.mjs
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    let source = String(result.source);
    if (url.endsWith('/structure/test/fixtures.mjs')) {
      source = source.replace('  const dir = mkdtempSync',
        "  if (process.env.MIRROR_CAPTURE) capture(process.env.MIRROR_CAPTURE + '.' + process.pid + '.jsonl', JSON.stringify({ name: t.name, files }) + '\\n');\n  const dir = mkdtempSync");
    } else if (url.endsWith('/structure/readers/node.mjs')) {
      source = source.replace('  let texts = new Map()', '  let captureFiles = {};\n  let texts = new Map()')
        .replace('    setup(manifests) {', '    setup(manifests) { captureFiles = Object.fromEntries(manifests.map(({ file, text }) => [file, text]));')
        .replace('    edges(file, text) {',
        "    edges(file, text) {\n      if (process.env.MIRROR_CAPTURE && root !== process.env.MIRROR_REPO && !Object.values(captureFiles).some(source => source.includes('__mirrorDone'))) capture(process.env.MIRROR_CAPTURE + '.' + process.pid + '.jsonl', JSON.stringify({ name: 'node reader: ' + file, files: { ...captureFiles, [file]: text } }) + '\\n');");
    } else if (url.endsWith('/structure/test/rust.test.mjs')) {
      source = source.replace('  const inputs = { ...workspace, ...files };', "  const inputs = { ...workspace, ...files };\n  if (process.env.MIRROR_CAPTURE) capture(process.env.MIRROR_CAPTURE + '.' + process.pid + '.jsonl', JSON.stringify({ name: 'Rust reader fixture', files: inputs }) + '\\n');");
    } else return result;
    return { ...result, source: "import { appendFileSync as capture } from 'node:fs';\n" + source };
  },
});
