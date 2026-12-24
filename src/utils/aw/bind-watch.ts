import { spawn } from 'child_process';
import { cliProgramArguments } from './launchd';

export const BIND_WATCH_DEFAULT_TIMEOUT_SECONDS = 1800;
export const BIND_WATCH_DEFAULT_INTERVAL_SECONDS = 2;

export interface BindWatcherOptions {
  timeoutSeconds?: number;
  intervalSeconds?: number;
}

/**
 * 后台拉起 bind-watch：新会话的会话 ID 落盘时机因 runtime 而异（Codex 需首次输入，
 * Qoder CN 启动即写入 state.json），由它轮询按 cwd 补绑，绑完即退出。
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
