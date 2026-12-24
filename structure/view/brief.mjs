// The first page: the whole project in the fewest words that let an agent find its way, everything else a call away.
import { existsSync, readFileSync } from 'node:fs';
import { join, posix as path } from 'node:path';
import { isCheck } from '../schema.mjs';
import { pieceFolders } from '../folders.mjs';
import { gapReport } from '../gaps.mjs';
import { keptBy } from './state.mjs';

const LISTED = 40, TOGETHER = 6, KEPT = 5;

// `work`: the work under way by part (workByPiece), named by its branch.
export function brief(root, table, inventory, gaps, { drafted = false, work = {} } = {}) {
  const folders = pieceFolders(table), rows = Object.entries(table.pieces), said = file => existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : '';
  const at = name => folders.get(name) === '.' ? '(root)' : folders.get(name);
  const now = name => (work[name] ?? []).map(({ name: branch, at, gate }) => `${branch} (${gate?.waiting ? 'at the gate' : gate?.state === 'rejected' ? 'refused by the gate' : 'in progress'}, last change ${new Date(at).toISOString().slice(0, 16)}Z)`);
  // The stores a part shares are the ones another agent must know of: they come first, with who else is there.
  const kept = keptBy(table, inventory), keeps = name => {
    const all = (kept[name] ?? []).map(({ name: store, filledBy, readBy }) => store + (filledBy.length ? ` (also filled by ${filledBy.map(at).join(', ')})` : '') + (readBy.length ? ` (read by ${readBy.map(at).join(', ')})` : '')).sort((a, b) => b.includes(' (') - a.includes(' ('));
    return all.length > KEPT ? [...all.slice(0, KEPT), `${all.length - KEPT} more: crete_api`] : all;
  };
  const line = ([name, row]) => {
    const does = row.does ?? (inventory.does ?? []).find(item => item.from === name)?.does;
    const uses = [...new Set([...row.imports.runtime, ...row.launches].map(item => item.piece ?? item))].filter(other => folders.has(other)).map(at);
    const facts = { takes: row.consumes, gives: row.produces, 'keeps tables': Object.keys(inventory.databases?.[name] ?? {}), stores: keeps(name), uses, 'NOW changed by': now(name) };
    return `- ${at(name)}${at(name) === name ? '' : ` (${name})`}${does ? `: ${does}` : ''}${Object.entries(facts).map(([word, list]) => list.length ? ` | ${word} ${list.join(', ')}` : '').join('')}`;
  };
  // The first paragraph under the title, and the commands the root package names.
  const about = said('README.md').split(/\n\s*\n/).find(part => part.trim() && !/^\s*[#<!\[]/.test(part))?.replace(/\s+/g, ' ').trim().slice(0, 400);
  const scripts = Object.entries(JSON.parse(said('package.json') || '{}').scripts ?? {}).slice(0, 12).map(([name, run]) => `${name} (${run.slice(0, 60)})`);
  // With no table a part is a package, which may be the whole project: say where its code is.
  const code = drafted ? [...Map.groupBy(inventory.files, file => path.dirname(file))].filter(([folder]) => folder !== '.').sort(([, a], [, b]) => b.length - a.length).slice(0, LISTED).map(([folder, files]) => `- ${folder}/: ${files.slice(0, 4).map(file => path.basename(file)).join(', ')}${files.length > 4 ? ` and ${files.length - 4} more` : ''}`) : [];
  const { kinds } = gapReport(gaps), left = gaps.filter(({ kind }) => kind === 'loose' || kind === 'stray').map(({ where }) => where);
  // Many in one folder are one body of work: one line.
  const lines = [...Map.groupBy(left, file => path.dirname(file))].flatMap(([folder, files]) => files.length >= TOGETHER ? [`${folder}/ (${files.length} files)`] : files);
  const section = (title, list) => list.length ? ['', title, ...list] : [];
  return [
    ...(table.folders?.['.'] ? [table.folders['.'], ''] : []),
    ...(about ? [about, ''] : []),
    `${inventory.files.length} code files, ${rows.length} parts${drafted ? ', drafted from its packages: there is no structure.json' : ''}. More: crete_api (a part's functions and promises), crete_inside (its files), crete_roads, crete_work, crete_gaps.`,
    ...section('Folders:', Object.entries(table.folders ?? {}).filter(([folder]) => folder !== '.').map(([folder, does]) => `- ${folder}/: ${does}`)),
    ...section('Parts:', rows.filter(([, row]) => !isCheck(row)).map(line)),
    ...section('Code, by folder:', code),
    ...section('Commands:', scripts.map(script => `- ${script}`)),
    ...section('Checks:', rows.filter(([, row]) => isCheck(row)).map(([name, row]) => `- ${name}: ${row.command}${now(name).map(who => ` | NOW changed by ${who}`).join('')}`)),
    '', `Does not fit: ${kinds.map(({ kind, count }) => `${count} ${kind}`).join(', ') || 'nothing'}`,
    ...section('Left over, look before deleting:', [...lines.slice(0, LISTED).map(line => `- ${line}`), ...(lines.length > LISTED ? [`- and ${lines.length - LISTED} more: crete_gaps`] : [])]),
  ].join('\n');
}
