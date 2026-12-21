#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { scan } from './scan.mjs';
import { validateTable } from './schema.mjs';
import { draw, checkDiagram } from './draw.mjs';
import { selftest } from './selftest.mjs';
import { draft, diff } from './draft.mjs';
import { apply, validateProposal } from './proposal.mjs';

const usage = 'usage: structure <check|scan --json|inventory|draw|draft [--diff]|selftest> [ROOT | --root ROOT] [--table FILE]\n       structure apply-proposal <proposals/name.json> [--root ROOT]';

function main(args = process.argv.slice(2)) {
  try {
    const [command, ...rest] = args;
    const commands = {
      check: ['root', 'table'], scan: ['root', 'table', 'json'], inventory: ['root', 'table'],
      draw: ['root', 'table', 'level', 'focus', 'depth', 'check'], draft: ['root', 'table', 'diff'], selftest: ['json'],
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
    const table = JSON.parse(readFileSync(values.table === undefined ? resolve(root, 'structure.json') : resolve(values.table), 'utf8'));
    if (command === 'apply-proposal') {
      const proposal = JSON.parse(readFileSync(resolve(positionals[0]), 'utf8'));
      const shape = validateProposal(proposal);
      if (shape.length) { console.error(shape.join('\n')); return 1; }
      const patched = apply(table, proposal);
      const invalid = validateTable(patched);
      const problems = invalid.length ? invalid : scan(root, patched).problems;
      if (problems.length) { console.error(problems.join('\n')); return 1; }
      writeFileSync(resolve(root, 'structure.json'), JSON.stringify(patched, null, 2) + '\n');
      console.log(`Applied ${positionals[0]} to ${resolve(root, 'structure.json')}; structure check passed`);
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
      console.log(`${inventory.outsideCoverage.length} tracked files outside dependency coverage; use inventory for paths`);
    }
    return inventory.problems.length ? 1 : 0;
  } catch (error) {
    console.error(error.message);
    return 2;
  }
}

process.exitCode = main();
