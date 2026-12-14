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
  recipients: 'recipients.mjs',
  validate: 'validate.mjs'
};

if (!cmd || cmd === '-h' || cmd === '--help' || !COMMANDS[cmd]) {
  console.log([
    'clarifier — Multiplayer /clarify for non-Git stakeholders',
    '',
    'Usage:',
    '  clarifier init <plan.md|spec.md|proposal.md> [--lang en|de] [--context <context.json>] [--out-dir <dir>] [--force]',
    '  clarifier build <context.json> <spec.json> -o <open-points.html> [--draft]',
    '  clarifier merge [--json|--copilot-prompt] [--clarified-by "<name>"] <file.html|.txt ...> [--code "CLR1:..."]',
    '  clarifier recipients [--json] [--roles A,R,C,I] [--all] <open-points.html | context.json spec.json>',
    '  clarifier validate <file.html ...>'
  ].join('\n'));
  process.exit(cmd && !COMMANDS[cmd] && cmd !== '-h' && cmd !== '--help' ? 1 : 0);
}

const scriptPath = path.join(__dirname, COMMANDS[cmd]);
const res = spawnSync(process.execPath, [scriptPath, ...rest], { stdio: 'inherit' });
process.exit(res.status ?? 1);
