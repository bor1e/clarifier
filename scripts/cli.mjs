#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const [cmd, ...rest] = process.argv.slice(2);

const COMMANDS = {
  init: 'init-case.mjs',
  build: 'build.mjs',
  merge: 'merge-answers.mjs',
  validate: 'validate.mjs'
};

if (!cmd || cmd === '-h' || cmd === '--help' || !COMMANDS[cmd]) {
  console.log([
    'clarifier — Multiplayer /clarify for non-Git stakeholders',
    '',
    'Usage:',
    '  clarifier init <plan.md|spec.md|proposal.md> [--context <context.json>] [--out-dir <dir>] [--atlassian]',
    '  clarifier build <context.json> <spec.json> -o <open-points.html>',
    '  clarifier merge [--json|--copilot-prompt] [--clarified-by "<name>"] [--publish-atlassian [--dry-run] [--yes]] <file.html|.json|.txt ...> [--code "CLR1:..."]',
    '  clarifier validate [file.html ...]'
  ].join('\n'));
  process.exit(cmd && !COMMANDS[cmd] && cmd !== '-h' && cmd !== '--help' ? 1 : 0);
}

const scriptPath = path.join(__dirname, COMMANDS[cmd]);
const res = spawnSync(process.execPath, [scriptPath, ...rest], { stdio: 'inherit' });
process.exit(res.status ?? 1);
