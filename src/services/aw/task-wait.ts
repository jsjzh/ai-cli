import pc from 'picocolors';
import { getErrorMessage } from '../../utils/exec';
import { hasUnboundAgents, reconcileBindings } from '../../utils/aw/bind-auto';
import { listItermSessions, liveSessionUuids } from '../../utils/aw/iterm';
import { isWatchdogLoaded } from '../../utils/aw/launchd';
import { sleep } from '../../utils/aw/launch';
import { loadProjectRecord, loadRegistry, loadWatchdogConfig } from '../../utils/aw/store';
import { Inspection } from '../../utils/aw/types';
import {
  WAIT_DEFAULT_INTERVAL_SECONDS,
  WAIT_DEFAULT_TIMEOUT_SECONDS,
  decideWait,
  findCurrentMainAgent,
  parseSecondsFlag,
  selectWaitAgents,
  WaitTarget,
} from '../../utils/aw/wait';
import { inspectAgent, psTable } from '../../utils/aw/watchdog';
import { parseArgs, requireWorkspace } from '../../utils/aw/workspace';

function printInspections(inspections: Inspection[], watchdogLoaded: boolean): void {
  for (const inspection of inspections) {
    let suffix = '';
    if (inspection.state === 'aborted_429') {
      suffix = watchdogLoaded ? '（等待 watchdog 续跑）' : '（watchdog 未加载）';
    }
    console.log(`  - ${inspection.agentId}: ${inspection.state}${suffix}`);
  }
}

function resolveTarget(workspace: string, raw: string | undefined): WaitTarget | null {
  const registry = loadRegistry();
  const agents = Object.values(registry.agents);
  const threadId = process.env.CODEX_THREAD_ID ?? '';
  const current = threadId ? agents.find((agent) => agent.threadId === threadId) : undefined;
  if (current && current.role !== 'main') {
    console.log(
      pc.red(`✖ 当前会话 ${current.agentId} 不是主 Agent；task wait 只由主 Agent 调用。`),
    );
    process.exitCode = 1;
    return null;
  }

  if (raw) {
    const parts = raw.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      console.log(pc.red('✖ 目标格式应为 <project>/<version>'));
      process.exitCode = 1;
      return null;
    }
    const [projectId, version] = parts;
    const project = loadProjectRecord(workspace, projectId);
    if (!project) {
      console.log(pc.red(`✖ 找不到项目记录：${projectId}`));
      process.exitCode = 1;
      return null;
    }
    if (!project.tasks.some((task) => task.version === version)) {
      console.log(pc.red(`✖ 找不到版本记录：${projectId}/${version}`));
      process.exitCode = 1;
      return null;
    }
    const parentId =
      current?.role === 'main' && current.project === projectId && current.version === version
        ? current.agentId
        : undefined;
    return { project: projectId, version, parentId };
  }

  const main = findCurrentMainAgent(agents, { threadId, cwd: process.cwd() });
  if (!main) {
    console.log(
      pc.red('✖ 无法识别当前主 Agent；请在主 Agent 会话内执行，或显式传入 <project>/<version>。'),
    );
    process.exitCode = 1;
    return null;
  }
  return { project: main.project, version: main.version, parentId: main.agentId };
}

export default async function taskWait(args: string[] = []): Promise<void> {
  const workspace = await requireWorkspace();
  const { positional, flags } = parseArgs(args);
  const target = resolveTarget(workspace, positional[0]);
  if (!target) return;

  const timeoutSeconds = parseSecondsFlag(flags.timeout, WAIT_DEFAULT_TIMEOUT_SECONDS, 0);
  const intervalSeconds = parseSecondsFlag(flags.interval, WAIT_DEFAULT_INTERVAL_SECONDS, 1);
  if (timeoutSeconds === null || intervalSeconds === null) {
    console.log(pc.red('✖ --timeout 需为不小于 0 的整数秒，--interval 需为不小于 1 的整数秒。'));
    process.exitCode = 1;
    return;
  }

  const initialAgents = selectWaitAgents(Object.values(loadRegistry().agents), target);
  if (initialAgents.length === 0) {
    console.log(
      pc.yellow('没有登记需要等待的子 Agent。task wait 只等待子 Agent，不等待主 Agent。'),
    );
    return;
  }

  const watchdogLoaded = isWatchdogLoaded();
  console.log(
    pc.cyan(`▶ 等待 ${target.project}/${target.version} 的 ${initialAgents.length} 个子 Agent`),
  );
  console.log(
    pc.dim(
      `超时 ${timeoutSeconds > 0 ? `${timeoutSeconds}s` : '不限'}，轮询 ${intervalSeconds}s；429 交由 watchdog 处理`,
    ),
  );

  const cfg = loadWatchdogConfig();
  const lastStates = new Map<string, string>();
  const startedAt = Date.now();
  const deadline =
    timeoutSeconds > 0 ? startedAt + timeoutSeconds * 1000 : Number.POSITIVE_INFINITY;

  for (;;) {
    if (hasUnboundAgents()) {
      const bound = reconcileBindings({ workspace, liveSessions: liveSessionUuids() });
      if (bound.length > 0) {
        console.log(
          pc.dim(
            `已自动补绑 ${bound.length} 个会话：${bound.map((item) => item.agentId).join(', ')}`,
          ),
        );
      }
    }
    const agents = selectWaitAgents(Object.values(loadRegistry().agents), target);
    if (agents.length === 0) {
      console.log(pc.yellow('当前没有已登记的子 Agent，停止等待。'));
      return;
    }

    let inspections: Inspection[];
    try {
      const sessions = listItermSessions();
      const psRows = psTable();
      const now = Date.now() / 1000;
      inspections = agents.map((agent) => inspectAgent(agent, cfg, sessions, psRows, now));
    } catch (error) {
      console.log(pc.red(`✖ 读取 Agent 状态失败：${getErrorMessage(error)}`));
      process.exitCode = 1;
      return;
    }

    for (const inspection of inspections) {
      if (lastStates.get(inspection.agentId) === inspection.state) continue;
      lastStates.set(inspection.agentId, inspection.state);
      let suffix = '';
      if (inspection.state === 'aborted_429') {
        suffix = watchdogLoaded ? '（等待 watchdog 续跑）' : '（watchdog 未加载）';
      }
      console.log(
        `${pc.dim(new Date().toLocaleTimeString('zh-CN', { hour12: false }))} ${inspection.agentId}: ${inspection.state}${suffix}`,
      );
    }

    const decision = decideWait(
      inspections.map((inspection) => inspection.state),
      watchdogLoaded,
    );
    if (decision.done) {
      if (decision.reason === 'all_completed') {
        console.log(pc.green('✔ 子 Agent 已全部停止，请核对回执、commit、测试和文档。'));
      } else {
        process.exitCode = 1;
        console.log(pc.yellow('⚠ 子 Agent 状态需要主 Agent 处理：'));
      }
      printInspections(inspections, watchdogLoaded);
      return;
    }

    if (Date.now() >= deadline) {
      process.exitCode = 1;
      console.log(pc.yellow(`⚠ 等待超时（${timeoutSeconds}s），仍有子 Agent 未结束：`));
      printInspections(inspections, watchdogLoaded);
      return;
    }

    await sleep(Math.min(intervalSeconds * 1000, Math.max(0, deadline - Date.now())));
  }
}
