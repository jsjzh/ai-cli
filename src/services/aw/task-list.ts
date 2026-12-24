import Table from 'cli-table3';
import pc from 'picocolors';
import { AGENT_ROLE_LABELS } from '../../utils/aw/types';
import { reconcileBindings } from '../../utils/aw/bind-auto';
import { liveSessionUuids } from '../../utils/aw/iterm';
import { getConfiguredWorkspace } from '../../utils/aw/paths';
import { loadRegistry, loadState } from '../../utils/aw/store';
import { parseArgs } from '../../utils/aw/workspace';

function formatTime(seconds?: number): string {
  if (!seconds) return '-';
  const date = new Date(seconds * 1000);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`;
}

export default async function taskList(args: string[] = []): Promise<void> {
  const { flags } = parseArgs(args);
  const includeGone = Boolean(flags.all);
  const live = liveSessionUuids();
  const bound = reconcileBindings({ workspace: getConfiguredWorkspace(), liveSessions: live });
  if (bound.length > 0) {
    console.log(
      pc.dim(`已自动补绑 ${bound.length} 个会话：${bound.map((item) => item.agentId).join(', ')}`),
    );
  }
  const registry = loadRegistry();
  const state = loadState();

  const rows = Object.values(registry.agents)
    .sort((a, b) => a.agentId.localeCompare(b.agentId))
    .map((agent) => {
      const st = state.agents[agent.agentId] ?? {};
      const alive = live ? live.has(agent.sessionUuid) : true;
      const agentState = alive ? (st.lastState ?? 'unknown') : 'session_gone';
      return {
        ...agent,
        state: agentState,
        alive,
        retry: `${st.retryCountTurn ?? 0}/${st.dailyCount ?? 0}`,
        lastCheck: formatTime(st.lastCheckAt),
      };
    });

  const gone = rows.filter((r) => !r.alive);
  const visible = includeGone ? rows : rows.filter((r) => r.alive);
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
    head: ['AGENT', '角色', '状态', '重试', '检查', '父 Agent', 'iTerm', 'Thread'],
    style: { head: ['cyan', 'bold'], border: ['gray'] },
  });
  for (const row of visible) {
    table.push([
      row.agentId,
      AGENT_ROLE_LABELS[row.role] ?? row.role,
      row.state,
      row.retry,
      row.lastCheck,
      row.parentId ?? '-',
      row.sessionUuid || '-',
      row.threadId || '未 bind',
    ]);
  }
  console.log(table.toString());
  if (gone.length > 0 && !includeGone) {
    console.log(
      pc.dim(`已隐藏 ${gone.length} 个会话已关闭的 Agent，可用 cli aw task list --all 查看。`),
    );
  }
}
