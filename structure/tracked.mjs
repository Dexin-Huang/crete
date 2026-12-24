import { spawnSync } from 'node:child_process';
import { lstatSync, statSync } from 'node:fs';
import { join } from 'node:path';

// What identifies the present content of every tracked file without reading any: while it stays the same, so does a scan.
export function stampOf(root) {
  const listed = spawnSync('git', ['-C', root, 'ls-files', '--stage', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout;
  return listed.split('\0').filter(Boolean).map(entry => {
    const stat = lstatSync(join(root, entry.slice(entry.indexOf('\t') + 1)), { throwIfNoEntry: false, bigint: true });
    return `${entry} ${stat?.mtimeNs} ${stat?.size} ${stat?.ino}`;
  }).join('\n');
}

// Files in the folder git neither tracks nor ignores: part of no commit, so of no map. A folder holding nothing else is one entry.
export function strays(root) {
  const listed = spawnSync('git', ['-C', root, 'ls-files', '--others', '--exclude-standard', '--directory', '--no-empty-directory', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout ?? '';
  return listed.split('\0').filter(file => file && !/(^|\/)node_modules\/?$/.test(file)).sort();
}

export function readTracked(root) {
  const problems = [], files = [], directories = [], nestedModules = [];
  const listed = spawnSync('git', ['-C', root, 'ls-files', '--stage', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (listed.status !== 0) throw new Error(`cannot list tracked files: ${listed.stderr || listed.error?.message}`);
  const tracked = new Set();
  for (const entry of listed.stdout.split('\0').filter(Boolean)) {
    const [header, file] = [entry.slice(0, entry.indexOf('\t')), entry.slice(entry.indexOf('\t') + 1)];
    const [mode] = header.split(' ');
    if (mode === '160000') continue;
    const segments = file.split('/');
    const modules = segments.indexOf('node_modules');
    if (modules >= 0) {
      if (modules > 0) nestedModules.push(segments.slice(0, modules + 1).join('/'));
      continue;
    }
    if (tracked.has(file)) continue;
    tracked.add(file);
    const parents = segments.slice(0, -1).map((_, i) => segments.slice(0, i + 1).join('/'));
    if (mode === '120000' || [...parents, file].some(path => lstatSync(join(root, path), { throwIfNoEntry: false })?.isSymbolicLink())) {
      problems.push(`${file}: repository symlink forbidden (except node_modules)`);
      continue;
    }
    directories.push(...parents.filter(path => !directories.includes(path)));
    if (!statSync(join(root, file), { throwIfNoEntry: false })?.isFile()) {
      problems.push(`${file}: tracked file missing from working tree`);
      continue;
    }
    files.push(file);
  }
  return { files, directories, nestedModules, problems };
}
