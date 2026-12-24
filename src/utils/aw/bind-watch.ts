import { spawn } from 'child_process';
import { cliProgramArguments } from './launchd';

export const BIND_WATCH_DEFAULT_TIMEOUT_SECONDS = 1800;
export const BIND_WATCH_DEFAULT_INTERVAL_SECONDS = 2;

export interface BindWatcherOptions {
  timeoutSeconds?: number;
  intervalSeconds?: number;
}

/**
 * 后台拉起 bind-watch：Codex 新会话要等用户第一次输入才产生 thread，
 * 由它轮询按 cwd 补绑，绑完即退出。
 */
export function spawnBindWatcher(options: BindWatcherOptions = {}): boolean {
  const [command, ...args] = cliProgramArguments(
    'aw',
    'bind-watch',
    '--timeout',
    String(options.timeoutSeconds ?? BIND_WATCH_DEFAULT_TIMEOUT_SECONDS),
    '--interval',
    String(options.intervalSeconds ?? BIND_WATCH_DEFAULT_INTERVAL_SECONDS),
  );
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
