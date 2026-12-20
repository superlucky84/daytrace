#!/usr/bin/env node
const args = process.argv.slice(2);

if (args.length === 2 && args[0] === 'hook' && (args[1] === 'stop' || args[1] === 'session-end')) {
  // Claude Code hooks: load no database code, print nothing, never fail the turn.
  const { requestCapture } = await import('../dist/skills/hooks.js');
  requestCapture(args[1]);
} else {
  const { runCli } = await import('../dist/cli.js');
  process.exitCode = await runCli(args);
}
