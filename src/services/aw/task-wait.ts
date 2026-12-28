import pc from 'picocolors';
import { getErrorMessage } from '../../utils/exec';
import { hasUnboundAgents, reconcileBindings } from '../../utils/aw/bind-auto';
import { listItermSessions, liveSessionUuids } from '../../utils/aw/iterm';
import { AW_JSON_SCHEMA_VERSION, dispatchJson, emitJson, warmupJson } from '../../utils/aw/json';
import { isWatchdogLoaded } from '../../utils/aw/launchd';
import { sleep } from '../../utils/aw/launch';
import {
  advanceAgentLifecycle,
  AgentPhase,
  deriveAgentPhase,
  isWaitableAgent,
} from '../../utils/aw/phase';
import { listRuntimes } from '../../utils/aw/runtimes';
import {
  loadProjectRecord,
  loadRegistry,
  loadWatchdogConfig,
  upsertAgent,
} from '../../utils/aw/store';
import { AgentRecord, Inspection } from '../../utils/aw/types';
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

/** 等待期间心跳日志间隔（秒）。 */
export const WAIT_HEARTBEAT_SECONDS = 30;

type WaitStatus =
  'all_completed' | 'not_dispatched' | 'attention' | 'timeout' | 'no_agents' | 'error';

interface TargetResolution {
  target: WaitTarget | null;
  code?: string;
  message?: string;
}

interface WaitRow {
  agent: AgentRecord;
  inspection: Inspection;
  waitable: boolean;
  phase: AgentPhase;
}

function printRows(rows: WaitRow[], watchdogLoaded: boolean): void {
  for (const row of rows) {
    const { inspection } = row;
    let suffix = '';
    if (inspection.state === 'aborted_429') {
      suffix = watchdogLoaded ? '（等待 watchdog 续跑）' : '（watchdog 未加载）';
    } else if (!row.waitable) {
      suffix = '（尚未派发，不阻断等待）';
    }
    console.log(`  - ${inspection.agentId}: ${inspection.state}${suffix}`);
  }
}

function currentSessionIds(): string[] {
  const ids: string[] = [];
  for (const adapter of listRuntimes()) {
    const id = adapter.sessionIdFromEnv(process.env);
    if (id) ids.push(id);
  }
  return ids;
}

function resolveTarget(workspace: string, raw: string | undefined): TargetResolution {
  const registry = loadRegistry();
  const agents = Object.values(registry.agents);
  // 优先用 aw 注入的 AW_AGENT_ID；其次兼容各 runtime 的会话环境变量，最后靠 cwd 兜底。
  const agentId = (process.env.AW_AGENT_ID ?? '').trim();
  const sessionIds = currentSessionIds();
  const current =
    (agentId ? agents.find((agent) => agent.agentId === agentId) : undefined) ??
    sessionIds
      .map((id) => agents.find((agent) => agent.threadId === id))
      .find((agent): agent is (typeof agents)[number] => Boolean(agent));
  if (current && current.role !== 'main') {
    return {
      target: null,
      code: 'not_main_agent',
      message: `当前会话 ${current.agentId} 不是主 Agent；task wait 只由主 Agent 调用。`,
    };
  }

  if (raw) {
    const parts = raw.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return { target: null, code: 'invalid_target', message: '目标格式应为 <project>/<version>' };
    }
    const [projectId, version] = parts;
    const project = loadProjectRecord(workspace, projectId);
    if (!project) {
      return { target: null, code: 'project_not_found', message: `找不到项目记录：${projectId}` };
    }
    if (!project.tasks.some((task) => task.version === version)) {
      return {
        target: null,
        code: 'version_not_found',
        message: `找不到版本记录：${projectId}/${version}`,
      };
    }
    const parentId =
      current?.role === 'main' && current.project === projectId && current.version === version
        ? current.agentId
        : undefined;
    return { target: { project: projectId, version, parentId } };
  }

  const main = findCurrentMainAgent(agents, {
    agentId,
    threadId: sessionIds[0] ?? '',
    cwd: process.cwd(),
  });
  if (!main) {
    return {
      target: null,
      code: 'main_agent_not_found',
      message: '无法识别当前主 Agent；请在主 Agent 会话内执行，或显式传入 <project>/<version>。',
    };
  }
  return { target: { project: main.project, version: main.version, parentId: main.agentId } };
}

export default async function taskWait(args: string[] = []): Promise<void> {
  const workspace = await requireWorkspace();
  const { positional, flags } = parseArgs(args);
  const json = Boolean(flags.json);
  const requireAll = Boolean(flags['require-all']);
  const rawTarget = positional[0];
  // --json 时 stdout 只输出最终结果对象，进度与提示统一走 stderr。
  const log = (text: string): void => {
    if (json) console.error(text);
    else console.log(text);
  };

  const resolved = resolveTarget(workspace, rawTarget);
  if (!resolved.target) {
    if (json) {
      emitJson({
        schemaVersion: AW_JSON_SCHEMA_VERSION,
        target: rawTarget ?? null,
        status: 'error',
        error: { code: resolved.code, message: resolved.message },
      });
    } else {
      console.log(pc.red(`✖ ${resolved.message}`));
    }
    process.exitCode = 1;
    return;
  }
  const target = resolved.target;
  const targetText = `${target.project}/${target.version}`;

  const timeoutSeconds = parseSecondsFlag(flags.timeout, WAIT_DEFAULT_TIMEOUT_SECONDS, 0);
  const intervalSeconds = parseSecondsFlag(flags.interval, WAIT_DEFAULT_INTERVAL_SECONDS, 1);
  if (timeoutSeconds === null || intervalSeconds === null) {
    const message = '--timeout 需为不小于 0 的整数秒，--interval 需为不小于 1 的整数秒。';
    if (json) {
      emitJson({
        schemaVersion: AW_JSON_SCHEMA_VERSION,
        target: targetText,
        status: 'error',
        error: { code: 'invalid_flag', message },
      });
    } else {
      console.log(pc.red(`✖ ${message}`));
    }
    process.exitCode = 1;
    return;
  }

  const watchdogLoaded = isWatchdogLoaded();
  const initialAgents = selectWaitAgents(Object.values(loadRegistry().agents), target);
  if (initialAgents.length === 0) {
    if (json) {
      emitJson({
        schemaVersion: AW_JSON_SCHEMA_VERSION,
        target: targetText,
        status: 'no_agents',
        watchdogLoaded,
        requireAll,
        timeoutSeconds,
        intervalSeconds,
        waitedSeconds: 0,
        notDispatched: [],
        agents: [],
      });
    } else {
      console.log(
        pc.yellow('没有登记需要等待的子 Agent。task wait 只等待子 Agent，不等待主 Agent。'),
      );
    }
    return;
  }

  log(pc.cyan(`▶ 等待 ${targetText} 的 ${initialAgents.length} 个子 Agent`));
  log(
    pc.dim(
      `超时 ${timeoutSeconds > 0 ? `${timeoutSeconds}s` : '不限'}，轮询 ${intervalSeconds}s；只等待已通过 task dispatch 下发工作的子 Agent${requireAll ? '（--require-all：未下发也会告警）' : ''}；429 交由 watchdog 处理`,
    ),
  );

  const cfg = loadWatchdogConfig();
  const lastStates = new Map<string, string>();
  const startedAt = Date.now();
  let lastHeartbeatAt = startedAt;
  const deadline =
    timeoutSeconds > 0 ? startedAt + timeoutSeconds * 1000 : Number.POSITIVE_INFINITY;

  const emitFinal = (status: WaitStatus, rows: WaitRow[], notDispatched: string[]): void => {
    if (!json) return;
    emitJson({
      schemaVersion: AW_JSON_SCHEMA_VERSION,
      target: targetText,
      status,
      watchdogLoaded,
      requireAll,
      timeoutSeconds,
      intervalSeconds,
      waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
      notDispatched,
      agents: rows.map((row) => ({
        agentId: row.inspection.agentId,
        runtime: row.inspection.runtime ?? 'codex',
        state: row.inspection.state,
        phase: row.phase,
        warmup: warmupJson(row.agent.warmup),
        dispatch: dispatchJson(row.agent.dispatch),
      })),
    });
  };

  const emitError = (code: string, message: string): void => {
    if (json) {
      emitJson({
        schemaVersion: AW_JSON_SCHEMA_VERSION,
        target: targetText,
        status: 'error',
        watchdogLoaded,
        requireAll,
        timeoutSeconds,
        intervalSeconds,
        waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
        notDispatched: [],
        agents: [],
        error: { code, message },
      });
    } else {
      console.log(pc.red(`✖ ${message}`));
    }
    process.exitCode = 1;
  };

  for (;;) {
    if (hasUnboundAgents()) {
      const bound = reconcileBindings({ workspace, liveSessions: liveSessionUuids() });
      if (bound.length > 0) {
        log(
          pc.dim(
            `已自动补绑 ${bound.length} 个会话：${bound.map((item) => item.agentId).join(', ')}`,
          ),
        );
      }
    }
    const agents = selectWaitAgents(Object.values(loadRegistry().agents), target);
    if (agents.length === 0) {
      log(pc.yellow('当前没有已登记的子 Agent，停止等待。'));
      emitFinal('no_agents', [], []);
      return;
    }

    let rows: WaitRow[];
    try {
      const sessions = listItermSessions();
      const psRows = psTable();
      const now = Date.now() / 1000;
      rows = agents.map((initial) => {
        const inspection = inspectAgent(initial, cfg, sessions, psRows, now);
        // 把观察到的状态写回 warmup / dispatch（ready / working / completed），让 status / task list 能看到进度。
        const advanced = advanceAgentLifecycle(initial, inspection.state);
        const agent = advanced ?? initial;
        if (advanced) upsertAgent(advanced);
        const waitable = isWaitableAgent(agent);
        const phase = deriveAgentPhase({
          warmup: agent.warmup,
          dispatch: agent.dispatch,
          state: inspection.state,
          watchdogLoaded,
        });
        return { agent, inspection, waitable, phase };
      });
    } catch (error) {
      emitError('inspect_failed', `读取 Agent 状态失败：${getErrorMessage(error)}`);
      return;
    }

    const notDispatched = rows.filter((row) => !row.waitable).map((row) => row.inspection.agentId);
    const waitableRows = rows.filter((row) => row.waitable);

    for (const row of rows) {
      const key = `${row.inspection.agentId}:${row.inspection.state}`;
      if (lastStates.get(row.inspection.agentId) === key) continue;
      lastStates.set(row.inspection.agentId, key);
      let suffix = '';
      if (row.inspection.state === 'aborted_429') {
        suffix = watchdogLoaded ? '（等待 watchdog 续跑）' : '（watchdog 未加载）';
      } else if (!row.waitable) {
        suffix = '（尚未派发，不阻断等待）';
      }
      log(
        `${pc.dim(new Date().toLocaleTimeString('zh-CN', { hour12: false }))} ${row.inspection.agentId}: ${row.inspection.state}${suffix}`,
      );
    }

    if (requireAll && notDispatched.length > 0) {
      process.exitCode = 1;
      emitFinal('attention', rows, notDispatched);
      if (!json) {
        console.log(
          pc.yellow(
            `⚠ --require-all：以下子 Agent 尚未通过 task dispatch 下发工作：${notDispatched.join(', ')}`,
          ),
        );
        printRows(rows, watchdogLoaded);
      }
      return;
    }

    if (waitableRows.length === 0) {
      emitFinal('not_dispatched', rows, notDispatched);
      if (!json) {
        console.log(
          pc.yellow(
            `子 Agent 尚未通过 task dispatch 下发工作（${notDispatched.join(', ')}）；task wait 只等待已下发的工作，先 dispatch 再等待。`,
          ),
        );
        printRows(rows, watchdogLoaded);
      }
      return;
    }

    const failedDispatch = waitableRows.filter((row) => row.agent.dispatch?.status === 'failed');
    const decision =
      failedDispatch.length > 0
        ? ({ done: true, reason: 'attention' } as const)
        : decideWait(
            waitableRows.map((row) => row.inspection.state),
            watchdogLoaded,
          );
    if (decision.done) {
      if (decision.reason === 'all_completed') {
        emitFinal('all_completed', rows, notDispatched);
        if (!json) {
          console.log(pc.green('✔ 已下发的子 Agent 已全部结束，请核对回执、commit、测试和文档。'));
          printRows(rows, watchdogLoaded);
        }
        return;
      }
      process.exitCode = 1;
      emitFinal('attention', rows, notDispatched);
      if (!json) {
        console.log(pc.yellow('⚠ 子 Agent 状态需要主 Agent 处理：'));
        printRows(rows, watchdogLoaded);
      }
      return;
    }

    if (Date.now() >= deadline) {
      process.exitCode = 1;
      emitFinal('timeout', rows, notDispatched);
      if (!json) {
        console.log(pc.yellow(`⚠ 等待超时（${timeoutSeconds}s），仍有子 Agent 未结束：`));
        printRows(rows, watchdogLoaded);
      }
      return;
    }

    if (Date.now() - lastHeartbeatAt >= WAIT_HEARTBEAT_SECONDS * 1000) {
      lastHeartbeatAt = Date.now();
      const waited = Math.round((Date.now() - startedAt) / 1000);
      const summary = rows
        .map((row) => `${row.inspection.agentId}=${row.inspection.state}/${row.phase}`)
        .join(', ');
      log(pc.dim(`[心跳 ${waited}s] ${summary}`));
    }

    await sleep(Math.min(intervalSeconds * 1000, Math.max(0, deadline - Date.now())));
  }
}
