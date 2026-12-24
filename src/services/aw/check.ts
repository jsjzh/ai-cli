import { hasUnboundAgents, reconcileBindings } from '../../utils/aw/bind-auto';
import { liveSessionUuids } from '../../utils/aw/iterm';
import { AW_JSON_SCHEMA_VERSION, emitJson, isoFromSeconds } from '../../utils/aw/json';
import { getConfiguredWorkspace } from '../../utils/aw/paths';
import { runCheck } from '../../utils/aw/watchdog';
import { parseArgs } from '../../utils/aw/workspace';

export default async function check(args: string[] = []): Promise<void> {
  const { flags } = parseArgs(args);
  const json = Boolean(flags.json);
  if (!flags['dry-run'] && hasUnboundAgents()) {
    // 定时巡检前先按 cwd 自动补绑：会话启动后没执行 aw bind 时，watchdog 也能拿到 threadId。
    reconcileBindings({
      workspace: getConfiguredWorkspace(),
      liveSessions: liveSessionUuids(),
    });
  }
  const outcome = runCheck({ dryRun: Boolean(flags['dry-run']) });
  if (outcome.skipped) {
    if (json) {
      emitJson({
        schemaVersion: AW_JSON_SCHEMA_VERSION,
        checkedAt: isoFromSeconds(outcome.checkedAt),
        skipped: true,
        results: [],
      });
    } else {
      console.error('另一个 aw check 正在运行，跳过。');
    }
    return;
  }
  if (json) {
    emitJson({
      schemaVersion: AW_JSON_SCHEMA_VERSION,
      checkedAt: isoFromSeconds(outcome.checkedAt),
      skipped: false,
      results: outcome.results,
    });
    return;
  }
  console.log(JSON.stringify({ checkedAt: outcome.checkedAt, results: outcome.results }, null, 2));
}
