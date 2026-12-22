import { runCheck } from '../../utils/aw/watchdog';
import { parseArgs } from '../../utils/aw/workspace';

export default async function check(args: string[] = []): Promise<void> {
  const { flags } = parseArgs(args);
  const outcome = runCheck({ dryRun: Boolean(flags['dry-run']) });
  if (outcome.skipped) {
    console.error('另一个 aw check 正在运行，跳过。');
    return;
  }
  console.log(JSON.stringify({ checkedAt: outcome.checkedAt, results: outcome.results }, null, 2));
}
