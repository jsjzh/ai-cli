import Table from 'cli-table3';
import pc from 'picocolors';
import { AGENT_ROLE_LABELS } from '../../utils/aw/types';
import { reconcileBindings } from '../../utils/aw/bind-auto';
import { liveSessionUuids } from '../../utils/aw/iterm';
import {
  AW_JSON_SCHEMA_VERSION,
  dispatchJson,
  emitJson,
  isoFromSeconds,
  warmupJson,
} from '../../utils/aw/json';
import { isWatchdogLoaded } from '../../utils/aw/launchd';
import { deriveAgentPhase } from '../../utils/aw/phase';
import { getConfiguredWorkspace } from '../../utils/aw/paths';
import { agentRuntimeId } from '../../utils/aw/runtimes';
import { loadRegistry, loadState } from '../../utils/aw/store';
import { parseArgs } from '../../utils/aw/workspace';

function formatTime(seconds?: number): string {
  if (!seconds) return '-';
  const date = new Date(seconds * 1000);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`;
}

export default async function taskList(args: string[] = []): Promise<void> {
  const { flags } = parseArgs(args);
  const json = Boolean(flags.json);
  const includeGone = Boolean(flags.all);
  const live = liveSessionUuids();
  const bound = reconcileBindings({ workspace: getConfiguredWorkspace(), liveSessions: live });
  if (bound.length > 0 && !json) {
    console.log(
      pc.dim(`已自动补绑 ${bound.length} 个会话：${bound.map((item) => item.agentId).join(', ')}`),
    );
  }
  const registry = loadRegistry();
  const state = loadState();
  const watchdogLoaded = isWatchdogLoaded();

  const rows = Object.values(registry.agents)
    .sort((a, b) => a.agentId.localeCompare(b.agentId))
    .map((agent) => {
      const st = state.agents[agent.agentId] ?? {};
      const alive = live ? live.has(agent.sessionUuid) : true;
      // 新会话尚未绑定会话 ID（Codex 需首次输入后才产生 thread），此时不是异常，是等待补绑。
      const pending = alive && !agent.threadId;
      const agentState = !alive
        ? 'session_gone'
        : pending
          ? 'awaiting_input'
          : (st.lastState ?? 'unknown');
      return {
        ...agent,
        runtime: agentRuntimeId(agent),
        state: agentState,
        alive,
        pending,
        retryCountTurn: st.retryCountTurn ?? 0,
        dailyCount: st.dailyCount ?? 0,
        lastCheckAt: st.lastCheckAt,
      };
    });

  const gone = rows.filter((r) => !r.alive);
  const visible = includeGone ? rows : rows.filter((r) => r.alive);
  if (json) {
    emitJson({
      schemaVersion: AW_JSON_SCHEMA_VERSION,
      all: includeGone,
      autoBound: bound.map((item) => item.agentId),
      watchdogLoaded,
      hiddenGoneCount: includeGone ? 0 : gone.length,
      agents: visible.map((row) => ({
        agentId: row.agentId,
        runtime: row.runtime,
        project: row.project,
        version: row.version,
        repoId: row.repoId || null,
        role: row.role,
        cwd: row.cwd || null,
        parentId: row.parentId ?? null,
        threadId: row.threadId || null,
        sessionUuid: row.sessionUuid || null,
        tty: row.tty || null,
        branch: row.branch || null,
        bound: Boolean(row.threadId),
        pending: row.pending,
        alive: row.alive,
        state: row.state,
        phase: deriveAgentPhase({
          warmup: row.warmup,
          dispatch: row.dispatch,
          state: row.state,
          watchdogLoaded,
        }),
        warmup: warmupJson(row.warmup),
        dispatch: dispatchJson(row.dispatch),
        retryCountTurn: row.retryCountTurn,
        dailyCount: row.dailyCount,
        lastCheckAt: isoFromSeconds(row.lastCheckAt),
        registeredAt: isoFromSeconds(row.registeredAt),
        updatedAt: isoFromSeconds(row.updatedAt),
      })),
    });
    return;
  }

  if (visible.length === 0) {
    console.log(pc.yellow('注册表中没有仍然存活的 Agent 会话。先执行 cli aw task new。'));
    if (gone.length > 0) {
      console.log(
        pc.dim(`已隐藏 ${gone.length} 个会话已关闭的 Agent，可用 cli aw task list --all 查看。`),
      );
    }
    return;
  }

  const table = new Table({
    head: [
      'AGENT',
      '角色',
      'Runtime',
      '状态',
      '阶段',
      '重试',
      '检查',
      '父 Agent',
      'iTerm',
      'Session',
    ],
    style: { head: ['cyan', 'bold'], border: ['gray'] },
  });
  for (const row of visible) {
    const phase = deriveAgentPhase({
      warmup: row.warmup,
      dispatch: row.dispatch,
      state: row.state,
      watchdogLoaded,
    });
    table.push([
      row.agentId,
      AGENT_ROLE_LABELS[row.role] ?? row.role,
      row.runtime,
      row.state,
      phase,
      `${row.retryCountTurn}/${row.dailyCount}`,
      formatTime(row.lastCheckAt),
      row.parentId ?? '-',
      row.sessionUuid || '-',
      row.threadId || (row.pending ? '待绑定' : '未 bind'),
    ]);
  }
  console.log(table.toString());
  if (visible.some((row) => row.pending)) {
    console.log(
      pc.dim(
        '待绑定：新会话尚未绑定会话 ID。Codex 需发送第一条消息后才产生 thread；Qoder CN 启动后写入 state.json；自动补绑会接管（无需手动 bind）。',
      ),
    );
  }
  if (gone.length > 0 && !includeGone) {
    console.log(
      pc.dim(`已隐藏 ${gone.length} 个会话已关闭的 Agent，可用 cli aw task list --all 查看。`),
    );
  }
}
