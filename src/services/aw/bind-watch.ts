import { pendingBindAgents, reconcileBindings } from '../../utils/aw/bind-auto';
import {
  BIND_WATCH_DEFAULT_INTERVAL_SECONDS,
  BIND_WATCH_DEFAULT_TIMEOUT_SECONDS,
} from '../../utils/aw/bind-watch';
import { liveSessionUuids } from '../../utils/aw/iterm';
import { sleep } from '../../utils/aw/launch';
import { bindWatchLockPath, getConfiguredWorkspace } from '../../utils/aw/paths';
import { acquirePathLock, releasePathLock } from '../../utils/aw/store';
import { parseSecondsFlag } from '../../utils/aw/wait';
import { parseArgs } from '../../utils/aw/workspace';

/** 内部命令：轮询按 cwd 补绑新会话 ID（Codex thread / Qoder CN session，由 task new / open / add 后台拉起）。 */
export default async function bindWatch(args: string[] = []): Promise<void> {
  const { flags } = parseArgs(args);
  const timeoutSeconds = parseSecondsFlag(flags.timeout, BIND_WATCH_DEFAULT_TIMEOUT_SECONDS, 0);
  const intervalSeconds = parseSecondsFlag(flags.interval, BIND_WATCH_DEFAULT_INTERVAL_SECONDS, 1);
  if (timeoutSeconds === null || intervalSeconds === null) {
    console.error(
      'ERROR: bind-watch 的 --timeout 需为不小于 0 的整数秒，--interval 需为不小于 1 的整数秒。',
    );
    process.exitCode = 2;
    return;
  }

  const lockFile = bindWatchLockPath();
  if (!acquirePathLock(lockFile, timeoutSeconds + 120)) return;
  try {
    const deadline =
      timeoutSeconds > 0 ? Date.now() + timeoutSeconds * 1000 : Number.POSITIVE_INFINITY;
    for (;;) {
      const liveSessions = liveSessionUuids();
      reconcileBindings({ workspace: getConfiguredWorkspace(), liveSessions });
      // 没有待绑定的存活会话（已绑上，或分屏被关掉）就退出。
      if (pendingBindAgents({ liveSessions }).length === 0) return;
      if (Date.now() >= deadline) return;
      await sleep(intervalSeconds * 1000);
    }
  } finally {
    releasePathLock(lockFile);
  }
}
