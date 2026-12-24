import { pieceFolder } from './folders.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const portable = value => typeof value === 'string' && value.length > 0 && !value.startsWith('/') && !/^[A-Za-z]:/.test(value) && !/[\\\0\r\n]/.test(value) && !value.split('/').includes('..');
const KINDS = ['import', 'launch', 'external', 'external-program', 'computed', 'invalid', 'unowned-import', 'unowned-launch', 'untracked', 'relative-import', 'package-subpath', 'table'];

const CHECK_KINDS = ['check', 'harness', 'verification'];
export const isCheck = row => CHECK_KINDS.includes(row.kind);
// The check a row carries, if any: a check row's own command, or the `check` a runtime row declares for itself.
export const checkOf = row => isCheck(row) ? { command: row.command, safe: row.safe === true } : row.check && { command: row.check.command, safe: row.check.safe === true };
export function validateTable(table) {
  const problems = [];
  const bad = (at, message) => problems.push(`${at}: ${message}`);
  function record(value, at, keys) {
    if (!object(value)) { bad(at, 'expected a map'); return false; }
    if (keys) for (const key of Object.keys(value)) if (!keys.includes(key)) bad(at, `unknown field ${key}`);
    return true;
  }
  function string(value, at, nonempty = true) {
    if (typeof value !== 'string' || (nonempty && !value.trim())) { bad(at, 'expected a non-empty string'); return false; }
    return true;
  }
  function list(value, at, { paths = false, unique = false, noun = 'value', nonempty = false } = {}) {
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string') || (nonempty && !value.length)) {
      bad(at, 'expected a list of strings'); return false;
    }
    if (paths && value.some(item => !portable(item))) bad(at, 'expected a list of portable repository paths or globs');
    if (unique && new Set(value).size !== value.length) bad(at, `duplicate ${noun}`);
    return true;
  }
  function boolean(value, at) {
    if (typeof value !== 'boolean') bad(at, 'expected a boolean');
  }
  function permissions(value, at) {
    if (!Array.isArray(value)) { bad(at, 'expected a list of permissions'); return; }
    value.forEach((item, i) => {
      const path = `${at}[${i}]`;
      if (typeof item === 'string') { string(item, path); return; }
      if (!record(item, path, ['piece', 'paths'])) return;
      string(item.piece, `${path}.piece`);
      list(item.paths, `${path}.paths`, { paths: true });
    });
  }
  if (!object(table) || !Number.isSafeInteger(table.version) || table.version <= 0) return ['version: expected a positive integer schema major (v1 accepts only 1)'];
  if (table.version !== 1) return [`version: unsupported schema major ${table.version}; v1 accepts only 1 (no published version 0)`];
  record(table, 'table', ['version', 'pieceRoots', 'testPaths', 'contractRoots', 'artifacts', 'inputs', 'deliverables', 'pieces', 'exceptions', 'launchFiles', 'shapes', 'folders']);
  function shapes(value, at) {
    if (record(value, at)) for (const [name, fields] of Object.entries(value)) if (record(fields, `${at}.${name}`)) {
      for (const [field, type] of Object.entries(fields)) if (typeof type !== 'string') bad(`${at}.${name}.${field}`, 'expected the field\'s type as text');
    }
  }
  if ('shapes' in table) shapes(table.shapes, 'shapes');
  // What a folder of several parts is, in one line; "." is the whole project.
  if ('folders' in table && record(table.folders, 'folders')) for (const [folder, does] of Object.entries(table.folders)) {
    if (typeof does !== 'string' || !does.trim() || /[\r\n]/.test(does)) bad(`folders.${folder}`, 'expected one line saying what the folder is');
    if (folder !== '.' && !Object.values(object(table.pieces) ? table.pieces : {}).some(row => pieceFolder(row?.paths)?.startsWith(folder + '/'))) bad(`folders.${folder}`, 'no part is inside this folder');
  }
  if ('launchFiles' in table) list(table.launchFiles, 'launchFiles', { paths: true });
  for (const key of ['pieceRoots', 'testPaths', 'contractRoots']) list(table[key], key, { paths: true, nonempty: key === 'contractRoots' });
  for (const key of ['inputs', 'deliverables']) list(table[key], key, { unique: true, noun: 'artifact' });
  if (record(table.artifacts, 'artifacts')) for (const [name, artifact] of Object.entries(table.artifacts)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) bad(name, 'invalid artifact name');
    if (!record(artifact, name, ['meaning', 'contract', 'kind', 'type'])) continue;
    if (typeof artifact.meaning !== 'string' || !artifact.meaning.trim() || /[\r\n]/.test(artifact.meaning)) bad(name, 'artifact needs a one-line meaning');
    if (!portable(artifact.contract)) bad(name, 'contract must name an existing file under contractRoots (portable repository path required)');
    if ('type' in artifact) string(artifact.type, `${name}.type`);
    if ('kind' in artifact && artifact.kind !== 'verdict') bad(name, `unknown artifact kind ${artifact.kind}`);
  }
  if (record(table.pieces, 'pieces')) for (const [name, row] of Object.entries(table.pieces)) {
    string(name, 'piece name');
    if (!record(row, name, ['paths', 'kind', 'does', 'pure', 'consumes', 'produces', 'imports', 'launches', 'external', 'testPaths', 'testOnly', 'node', 'guards', 'command', 'safe', 'check', 'readers', 'meta', 'dynamic', 'database', 'tables'])) continue;
    if ('does' in row && (typeof row.does !== 'string' || !row.does.trim() || /[\r\n]/.test(row.does))) bad(`${name}.does`, 'expected one line saying what the block turns its inputs into');
    if ('pure' in row) {
      boolean(row.pure, `${name}.pure`);
      if (row.kind !== 'runtime' || row.testOnly) bad(`${name}.pure`, 'only runtime blocks can be pure');
    }
    if (pieceFolder(row.paths) === undefined) bad(name, 'paths must name exactly one whole folder subtree (folder/** or ** for the root)');
    if (!['runtime', ...CHECK_KINDS].includes(row.kind)) bad(name, `unknown station kind ${row.kind}`);
    for (const key of ['consumes', 'produces']) list(row[key], `${name}.${key}`, { unique: true, noun: 'artifact' });
    if (record(row.imports, `${name}.imports`, ['runtime', 'test'])) for (const phase of ['runtime', 'test']) permissions(row.imports[phase], `${name}.imports.${phase}`);
    permissions(row.launches, `${name}.launches`);
    if (record(row.external, `${name}.external`, ['runtime', 'test', 'programs'])) {
      for (const phase of ['runtime', 'test']) list(row.external[phase], `${name}.external.${phase}`, { paths: true });
      if ('programs' in row.external && record(row.external.programs, `${name}.external.programs`, ['runtime', 'test'])) {
        for (const phase of ['runtime', 'test']) list(row.external.programs[phase], `${name}.external.programs.${phase}`, { paths: true });
      }
    }
    if ('dynamic' in row && record(row.dynamic, `${name}.dynamic`, ['runtime', 'test'])) {
      if (!Object.keys(row.dynamic).length) bad(`${name}.dynamic`, 'expected at least one phase reason');
      for (const [phase, reason] of Object.entries(row.dynamic)) string(reason, `${name}.dynamic.${phase}`);
    }
    list(row.readers, `${name}.readers`, { unique: true, noun: 'reader' });
    if ('testPaths' in row) list(row.testPaths, `${name}.testPaths`, { paths: true });
    if ('testOnly' in row) boolean(row.testOnly, `${name}.testOnly`);
    if (isCheck(row)) {
      list(row.guards, `${name}.guards`, { unique: true, noun: 'guarded piece' });
      string(row.command, `${name}.command`);
      if ('safe' in row) boolean(row.safe, `${name}.safe`);
    } else for (const field of ['guards', 'command', 'safe']) if (field in row) bad(name, `${field} is only allowed on check-kind pieces`);
    if ('check' in row) {
      if (row.kind !== 'runtime' || row.testOnly) bad(`${name}.check`, 'only runtime blocks that are not testOnly can declare their own check');
      if (record(row.check, `${name}.check`, ['command', 'safe'])) {
        const { command } = row.check;
        if (typeof command !== 'string' || !command.trim() || /[\r\n]/.test(command)) bad(`${name}.check.command`, 'expected a non-empty single-line string');
        if ('safe' in row.check) boolean(row.check.safe, `${name}.check.safe`);
      }
    }
    if ('database' in row) shapes(row.database, `${name}.database`);
    if ('tables' in row) list(row.tables, `${name}.tables`, { unique: true, noun: 'table' });
    if ('meta' in row) record(row.meta, `${name}.meta`);
    if (!('node' in row) || !record(row.node, `${name}.node`, ['names', 'builtins', 'noNestedModules', 'exactPackageImports', 'noCrossPieceRelativeImports', 'lexicalLoads', 'forbiddenText', 'manifest'])) continue;
    const node = row.node;
    if ('names' in node) list(node.names, `${name}.node.names`, { unique: true, noun: 'alias' });
    if ('builtins' in node) list(node.builtins, `${name}.node.builtins`, { paths: true, unique: true, noun: 'built-in' });
    for (const key of ['noNestedModules', 'exactPackageImports', 'noCrossPieceRelativeImports', 'lexicalLoads']) if (key in node) boolean(node[key], `${name}.node.${key}`);
    if ('forbiddenText' in node) {
      if (!Array.isArray(node.forbiddenText)) bad(`${name}.node.forbiddenText`, 'expected an array');
      else node.forbiddenText.forEach((rule, i) => {
        const at = `${name}.node.forbiddenText[${i}]`;
        if (!record(rule, at, ['paths', 'pattern'])) return;
        list(rule.paths, `${at}.paths`, { paths: true });
        if (string(rule.pattern, `${at}.pattern`, false)) {
          try { new RegExp(rule.pattern); } catch { bad(at, 'invalid regular expression'); }
        }
      });
    }
    if ('manifest' in node && record(node.manifest, `${name}.node.manifest`, ['paths', 'fields'])) {
      list(node.manifest.paths, `${name}.node.manifest.paths`, { paths: true });
      if (record(node.manifest.fields, `${name}.node.manifest.fields`)) for (const [field, assertion] of Object.entries(node.manifest.fields)) {
        if (assertion !== 'absent' && assertion !== 'empty') list(assertion, `${name}.node.manifest.fields.${field}`);
      }
    }
  }
  const aliases = new Map();
  for (const [name, row] of Object.entries(table.pieces ?? {})) {
    if (!Array.isArray(row?.node?.names)) continue;
    for (const alias of row.node.names) {
      if (!aliases.has(alias)) aliases.set(alias, new Set());
      aliases.get(alias).add(name);
    }
  }
  for (const [alias, owners] of aliases) if (owners.size !== 1) bad(`node.names ${alias}`, `expected one piece, found ${owners.size}`);
  if (!Array.isArray(table.exceptions)) bad('exceptions', 'expected an array');
  else table.exceptions.forEach((item, i) => {
    const at = `exceptions[${i}]`;
    const dead = item?.kind === 'dead-station';
    if (!record(item, at, dead ? ['kind', 'piece', 'reason'] : ['file', 'phase', 'kind', 'target', 'detail', 'reason', 'from'])) return;
    if (!string(item.reason, `${at} ${dead ? `dead station ${item.piece}` : item.kind} reason`)) bad(at, 'stale or invalid exception');
    if (dead) string(item.piece, `${at}.piece`);
    else {
      if (!portable(item.file)) bad(`${at}.file`, 'expected a portable repository path');
      if (!['runtime', 'test'].includes(item.phase)) bad(`${at}.phase`, 'expected runtime or test');
      if (!KINDS.includes(item.kind)) bad(`${at}.kind`, 'unknown dependency diagnostic kind');
      string(item.target, `${at}.target`, false);
      string(item.detail, `${at}.detail`, false);
      if ('from' in item) string(item.from, `${at}.from`);
    }
  });
  return problems;
}
