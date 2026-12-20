import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveDaytraceHome } from '../core/paths.js';

const label = 'io.daytrace.capture';
function xml(s: string) {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
export function plist(node: string, cli: string, home: string, searchPath: string) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(cli)}</string><string>capture</string><string>--scheduled</string></array>
<key>EnvironmentVariables</key><dict><key>DAYTRACE_HOME</key><string>${xml(home)}</string><key>PATH</key><string>${xml(searchPath)}</string></dict>
<key>StartInterval</key><integer>600</integer>
</dict></plist>\n`;
}
export function schedule(action: string, configured: boolean) {
  if (!['install', 'uninstall'].includes(action)) throw new Error('Usage: schedule install|uninstall');
  if (process.platform !== 'darwin' || !process.getuid) throw new Error('Scheduling requires macOS launchd');
  return manageLaunchAgent(action, configured, os.homedir(), process.getuid(), (...args: string[]) =>
    spawnSync('/bin/launchctl', args, { encoding: 'utf8' }),
  );
}

export function manageLaunchAgent(
  action: string,
  configured: boolean,
  home: string,
  uid: number,
  run: (...args: string[]) => { status: number | null; stderr: string },
) {
  const dir = path.join(home, 'Library', 'LaunchAgents');
  const file = path.join(dir, label + '.plist');
  const domain = 'gui/' + uid;

  if (action === 'install' && !configured)
    throw new Error('Register workspace roots with daytrace init first');
  if (fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes('<string>' + label + '</string>'))
    throw new Error('Unmanaged launch agent');
  if (run('print', domain + '/' + label).status === 0) {
    const result = run('bootout', domain + '/' + label);
    if (result.status !== 0) throw new Error(result.stderr || 'launchctl bootout failed');
  }
  if (action === 'install') {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      file,
      plist(
        process.execPath,
        fs.realpathSync(process.argv[1]!),
        resolveDaytraceHome(),
        process.env.PATH ?? '/usr/bin:/bin',
      ),
      { mode: 0o600 },
    );
    const result = run('bootstrap', domain, file);
    if (result.status !== 0) throw new Error(result.stderr || 'launchctl bootstrap failed');
  } else fs.rmSync(file, { force: true });
  return { action, file };
}
