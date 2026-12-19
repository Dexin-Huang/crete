#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { scan } from './scan.mjs';
import { validateTable } from './schema.mjs';
import { draw, checkDiagram } from './draw.mjs';
import { selftest } from './selftest.mjs';

const usage = 'usage: structure <check|scan --json|inventory|draw|selftest> [ROOT | --root ROOT]';

export function main(args = process.argv.slice(2)) {
  try {
    const [command, ...rest] = args;
    const commands = {
      check: ['root'], scan: ['root', 'json'], inventory: ['root', 'json'],
      draw: ['root', 'level', 'focus', 'depth', 'check'], selftest: ['json'],
    };
    if (!Object.hasOwn(commands, command)) throw new Error(usage);
    const options = Object.fromEntries(commands[command].map(name => [name, { type: name === 'json' ? 'boolean' : 'string' }]));
    const { values, positionals } = parseArgs({ args: rest, options, allowPositionals: true });
    if (positionals.length > 1 || (positionals.length && (values.root !== undefined || command === 'selftest'))) throw new Error(usage);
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
    const root = resolve(values.root ?? positionals[0] ?? process.cwd());
    const table = JSON.parse(readFileSync(resolve(root, 'structure.json'), 'utf8'));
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
