import Table from 'cli-table3';
import pc from 'picocolors';
import { LAUNCHD_LABEL } from '../../utils/aw/paths';
import { startWatchdog } from '../../utils/aw/launchd';
import { sleep } from '../../utils/aw/launch';
import { runCheck } from '../../utils/aw/watchdog';

export default async function start(): Promise<void> {
  try {
    const { plistFile } = startWatchdog();
    console.log(pc.green(`✔ 已加载 launchd 服务 ${LAUNCHD_LABEL}`));
    console.log(pc.dim(`plist: ${plistFile}`));

    let outcome = runCheck();
    for (let i = 0; i < 5 && outcome.skipped; i++) {
      await sleep(1200);
      outcome = runCheck();
    }
    if (outcome.skipped) {
      console.log(
        pc.yellow('另一个 aw check 正在运行，已跳过本次立即巡检；launchd 会继续按周期检查。'),
      );
      return;
    }
    if (outcome.results.length === 0) {
      console.log(pc.dim('注册表中还没有 Agent；执行 cli aw task new 创建版本会话。'));
      return;
    }
    const table = new Table({
      head: ['AGENT', '状态', '动作', '说明'],
      style: { head: ['cyan', 'bold'], border: ['gray'] },
    });
    for (const item of outcome.results) {
      table.push([item.agentId, item.state, item.action, item.reason || item.evidence || '-']);
    }
    console.log(pc.bold(pc.cyan('\n上次 Agent 巡检结果：')));
    console.log(table.toString());
  } catch (error) {
    console.log(
      pc.red(`✖ 启动看护服务失败：${error instanceof Error ? error.message : String(error)}`),
    );
    process.exitCode = 1;
  }
}
