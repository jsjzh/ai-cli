import fs from 'fs';
import path from 'path';
import { run } from '../exec';
import { LAUNCHD_LABEL, launchdErrPath, launchdOutPath, plistPath } from './paths';
import { ensureRuntime, loadWatchdogConfig } from './store';

export interface PlistOptions {
  label: string;
  programArguments: string[];
  intervalSeconds: number;
  outPath: string;
  errPath: string;
}

export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildPlist(options: PlistOptions): string {
  const args = options.programArguments
    .map((arg) => `    <string>${xmlEscape(arg)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(options.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>${options.intervalSeconds}</integer>
  <key>StandardOutPath</key><string>${xmlEscape(options.outPath)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(options.errPath)}</string>
</dict>
</plist>
`;
}

function uid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : 0;
}

export function isWatchdogLoaded(): boolean {
  try {
    return run('launchctl', ['list'], { timeout: 5000 }).stdout.includes(LAUNCHD_LABEL);
  } catch {
    return false;
  }
}

/** 用当前 cli 入口路径拼一条可后台执行的命令（node <entry> ...args）。 */
export function cliProgramArguments(...args: string[]): string[] {
  let entry = path.resolve(process.argv[1] ?? '');
  try {
    entry = fs.realpathSync(entry);
  } catch {
    // 保持解析前路径
  }
  return [process.execPath, entry, ...args];
}

export function watchdogProgramArguments(): string[] {
  return cliProgramArguments('aw', 'check');
}

export function startWatchdog(): { plistFile: string } {
  ensureRuntime();
  const cfg = loadWatchdogConfig();
  const plistFile = plistPath();
  fs.mkdirSync(path.dirname(plistFile), { recursive: true });
  const content = buildPlist({
    label: LAUNCHD_LABEL,
    programArguments: watchdogProgramArguments(),
    intervalSeconds: cfg.pollIntervalSeconds,
    outPath: launchdOutPath(),
    errPath: launchdErrPath(),
  });
  fs.writeFileSync(plistFile, content, 'utf8');
  try {
    fs.chmodSync(plistFile, 0o644);
  } catch {
    // ignore
  }

  const domain = `gui/${uid()}`;
  run('launchctl', ['bootout', domain, plistFile], { timeout: 5000 });
  const bootstrapped = run('launchctl', ['bootstrap', domain, plistFile], { timeout: 5000 });
  if (bootstrapped.status !== 0) {
    const loaded = run('launchctl', ['load', '-w', plistFile], { timeout: 5000 });
    if (loaded.status !== 0) {
      throw new Error(`launchctl 加载失败：${(bootstrapped.stderr || loaded.stderr || '').trim()}`);
    }
  }
  return { plistFile };
}

export function stopWatchdog(): { plistFile: string; removed: boolean } {
  const plistFile = plistPath();
  const domain = `gui/${uid()}`;
  run('launchctl', ['bootout', domain, plistFile], { timeout: 5000 });
  run('launchctl', ['bootout', `${domain}/${LAUNCHD_LABEL}`], { timeout: 5000 });
  let removed = false;
  if (fs.existsSync(plistFile)) {
    fs.unlinkSync(plistFile);
    removed = true;
  }
  return { plistFile, removed };
}
