import { hasUnboundAgents, reconcileBindings } from '../../utils/aw/bind-auto';
import { liveSessionUuids } from '../../utils/aw/iterm';
import { getConfiguredWorkspace } from '../../utils/aw/paths';
import { runCheck } from '../../utils/aw/watchdog';
import { parseArgs } from '../../utils/aw/workspace';

export default async function check(args: string[] = []): Promise<void> {
  const { flags } = parseArgs(args);
  if (!flags['dry-run'] && hasUnboundAgents()) {
    // 定时巡检前先按 cwd 自动补绑：会话启动后没执行 aw bind 时，watchdog 也能拿到 threadId。
    reconcileBindings({
      workspace: getConfiguredWorkspace(),
      liveSessions: liveSessionUuids(),
    });
  }
  const outcome = runCheck({ dryRun: Boolean(flags['dry-run']) });
  if (outcome.skipped) {
    console.error('另一个 aw check 正在运行，跳过。');
    return;
  }
  console.log(JSON.stringify({ checkedAt: outcome.checkedAt, results: outcome.results }, null, 2));
}
