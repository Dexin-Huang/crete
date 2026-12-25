#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { scan } from './scan.mjs';
import { validateTable } from './schema.mjs';
import { readTable, writeTable } from './table.mjs';
import { draw, checkDiagram } from './draw.mjs';
import { selftest } from './selftest.mjs';
import { draft, diff } from './draft.mjs';
import { apply, validateProposal } from './proposal.mjs';
import { changedShapes, record } from './shapes.mjs';
import { gapReport, gapsOf } from './gaps.mjs';
import { strays } from './tracked.mjs';
import { outdated } from './described.mjs';

const usage = 'usage: structure <check|scan --json|inventory|draw|draft [--diff]|record|split|gaps [--json]|descriptions [--json]|selftest> [ROOT | --root ROOT] [--table FILE]\n       structure apply-proposal <proposals/name.json> [--root ROOT]';

function main(args = process.argv.slice(2)) {
  try {
    const [command, ...rest] = args;
    const commands = {
      check: ['root', 'table'], scan: ['root', 'table', 'json'], inventory: ['root', 'table'],
      draw: ['root', 'table', 'level', 'focus', 'depth', 'check'], draft: ['root', 'table', 'diff'], selftest: ['json'], record: ['root'], split: ['root'], gaps: ['root', 'table', 'json'], descriptions: ['root', 'json'],
      'apply-proposal': ['root'],
    };
    if (!Object.hasOwn(commands, command)) throw new Error(usage);
    const options = Object.fromEntries(commands[command].map(name => [name, { type: name === 'json' || name === 'diff' ? 'boolean' : 'string' }]));
    const { values, positionals } = parseArgs({ args: rest, options, allowPositionals: true });
    if (positionals.length > 1 || (positionals.length && command !== 'apply-proposal' && (values.root !== undefined || command === 'selftest'))) throw new Error(usage);
    if (command === 'apply-proposal' && positionals.length !== 1) throw new Error(usage);
    if (command === 'scan' && !values.json) throw new Error('usage: structure scan --json [ROOT]');
    if (command === 'selftest') {
      const result = selftest();
      if (values.json) console.log(JSON.stringify(result, null, 2));
      else {
        for (const item of result.cases.filter(item => !item.passed)) console.error(`${item.rule}: ${item.name}: ${item.problems.join('; ')}`);
        console.log(`Selftest: ${result.passed} passed, ${result.failed} failed`);
      }
      return result.failed ? 1 : 0;
    }
    const root = resolve(values.root ?? (command === 'apply-proposal' ? process.cwd() : positionals[0]) ?? process.cwd());
    // A drafted table is printed, never written: adopting it is the owner's act.
    if (command === 'draft' && !values.diff) { console.log(JSON.stringify(draft(root), null, 2)); return 0; }
    // A project with no table yet is held to the one its own code drafts: what it lists is where to start.
    if (command === 'gaps') {
      const file = values.table === undefined ? resolve(root, 'structure.json') : resolve(values.table), drafted = values.table === undefined && !existsSync(file);
      const table = drafted ? draft(root) : values.table === undefined ? readTable(root) : JSON.parse(readFileSync(file, 'utf8')), invalid = validateTable(table);
      if (invalid.length) { console.error(invalid.join('\n')); return 1; }
      const inventory = scan(root, table), gaps = gapsOf(table, inventory, strays(root));
      if (values.json) { console.log(JSON.stringify({ drafted, ...gapReport(gaps), gaps }, null, 2)); return 0; }
      console.log(`${inventory.files.length} files read${drafted ? ' against a table drafted from the code (there is no structure.json)' : ''}. ${gaps.length ? 'What does not fit, in the order to clean up:' : 'Everything fits.'}`);
      for (const { kind, count, means, close } of gapReport(gaps).kinds) {
        console.log(`\n${count} ${kind}: ${means}\n  To close: ${close}`);
        for (const { part, where, why } of gaps.filter(gap => gap.kind === kind)) console.log(`  - ${part && part !== where ? `${part}: ` : ''}${where}${why ? ` (${why})` : ''}`);
      }
      return 0;
    }
    const table = values.table === undefined ? readTable(root) : JSON.parse(readFileSync(resolve(values.table), 'utf8'));
    if (command === 'apply-proposal') {
      const proposal = JSON.parse(readFileSync(resolve(positionals[0]), 'utf8'));
      const shape = validateProposal(proposal);
      if (shape.length) { console.error(shape.join('\n')); return 1; }
      const patched = apply(table, proposal);
      const invalid = validateTable(patched);
      const problems = invalid.length ? invalid : scan(root, patched).problems;
      if (problems.length) { console.error(problems.join('\n')); return 1; }
      const written = writeTable(root, patched);
      console.log(`Applied ${positionals[0]} to ${written.join(', ') || 'a table that had it already'}; structure check passed`);
      return 0;
    }
    // Every row into the folder it is about, so two parts never meet in one file.
    if (command === 'split') {
      const invalid = validateTable(table);
      if (invalid.length) { console.error(invalid.join('\n')); return 1; }
      console.log(writeTable(root, table, { split: true }).map(file => `wrote ${file}`).join('\n') || 'Every part already keeps its own row.');
      return 0;
    }
    // The shapes of the code as it is now become the table's: approving them is the owner's act, when it lands.
    if (command === 'record') {
      const invalid = validateTable(table);
      if (invalid.length) { console.error(invalid.join('\n')); return 1; }
      const next = record(table, scan(root, table)), changed = changedShapes(table, next);
      if (JSON.stringify(next) !== JSON.stringify(table)) writeTable(root, next);
      console.log(changed.map(name => `recorded ${name}`).join('\n') || 'The table already has every shape as the code has it.');
      return 0;
    }
    if (command === 'descriptions') {
      const invalid = validateTable(table);
      if (invalid.length) { console.error(invalid.join('\n')); return 1; }
      const found = outdated(root, table, scan(root, table));
      if (values.json) { console.log(JSON.stringify(found, null, 2)); return 0; }
      console.log(found.length ? `${found.length} to reread against the code:` : 'No part has changed much since its description was last held to the code.');
      for (const { part, does, at, added, gone, links } of found) console.log(`\n${part}: ${does}\n  since ${new Date(at).toISOString().slice(0, 10)}: ${[added.length && `${added.length} functions added`, gone.length && `${gone.length} gone`, ...links].filter(Boolean).join(', ')}`);
      return 0;
    }
    if (command === 'draft') {
      const lines = diff(root, table);
      console.log(lines.join('\n') || 'The table matches the code.');
      return lines.length ? 1 : 0;
    }
    if (command === 'draw') {
      const drawing = { level: values.level === undefined ? 1 : Number(values.level), focus: values.focus, depth: values.depth === undefined ? 1 : Number(values.depth) };
      const problems = validateTable(table);
      if (problems.length) { console.error(problems.join('\n')); return 1; }
      const inventory = scan(root, table);
      if (values.check !== undefined) {
        const problem = checkDiagram(readFileSync(resolve(root, values.check), 'utf8'), table, inventory, drawing);
        if (problem) { console.error(`${values.check}: ${problem}`); return 1; }
      } else process.stdout.write(draw(table, inventory, drawing));
      return 0;
    }
    const inventory = scan(root, table);
    if (command === 'scan' || command === 'inventory') console.log(JSON.stringify(inventory, null, 2));
    else {
      console.log(inventory.problems.join('\n') || `Structure: ${inventory.files.length} files checked`);
      const { kinds } = gapReport(gapsOf(table, inventory, strays(root)).filter(({ kind }) => kind !== 'broken'));
      if (kinds.length) console.log(`Does not fit: ${kinds.map(({ kind, count }) => `${count} ${kind}`).join(', ')}; structure gaps lists them`);
      console.log(`${inventory.outsideCoverage.length} tracked files outside dependency coverage; use inventory for paths`);
    }
    return inventory.problems.length ? 1 : 0;
  } catch (error) {
    console.error(error.message);
    return 2;
  }
}

process.exitCode = main();
