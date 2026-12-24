import fs from 'fs';
import pc from 'picocolors';
import { agentIdFor, updateAgentsThread } from '../../utils/aw/agents';
import { listItermSessions } from '../../utils/aw/iterm';
import { gitBranch } from '../../utils/aw/launch';
import { expandHome, getConfiguredWorkspace, versionDir } from '../../utils/aw/paths';
import { normalizeRuntimeId, requireRuntime } from '../../utils/aw/runtimes';
import {
  listPanes,
  loadPane,
  loadProjectRecord,
  logEvent,
  upsertAgent,
} from '../../utils/aw/store';
import { AgentRole, PaneRecord } from '../../utils/aw/types';
import { parseArgs } from '../../utils/aw/workspace';

function resolvePane(agentId: string | undefined): PaneRecord | null {
  if (agentId) return loadPane(agentId);
  const cwd = process.cwd();
  const matches = listPanes().filter((p) => expandHome(p.cwd) === cwd);
  return matches.length === 1 ? matches[0] : null;
}

export default async function bind(args: string[] = []): Promise<void> {
  const { flags } = parseArgs(args);
  const pane = resolvePane(typeof flags.id === 'string' ? flags.id : undefined);
  if (!pane) {
    console.error(
      'ERROR: 无法唯一确定 agent。请使用 cli aw bind --id <agent-id>，或先在本分屏执行 cli aw pane。',
    );
    for (const p of listPanes()) {
      console.error(`  - ${p.agentId}（cwd=${p.cwd}）`);
    }
    process.exitCode = 2;
    return;
  }

  const runtimeId = normalizeRuntimeId(
    typeof flags.runtime === 'string' ? flags.runtime : pane.runtime,
  );
  const adapter = requireRuntime(runtimeId);
  const threadId =
    (typeof flags['session-id'] === 'string' ? flags['session-id'] : '') ||
    (typeof flags['thread-id'] === 'string' ? flags['thread-id'] : '') ||
    adapter.sessionIdFromEnv(process.env);
  if (!threadId) {
    console.error(
      `ERROR: 找不到 ${adapter.label} 会话 ID（${adapter.sessionEnvVar}）；请在 ${adapter.label} 会话内执行 cli aw bind，或传 --session-id / --thread-id。`,
    );
    process.exitCode = 2;
    return;
  }

  const sessions = listItermSessions();
  const matches = sessions.filter((s) => s.uuid === pane.sessionUuid);
  if (matches.length !== 1) {
    console.error(
      `ERROR: iTerm session 命中 ${matches.length} 个（UUID=${pane.sessionUuid}），拒绝绑定。`,
    );
    process.exitCode = 2;
    return;
  }
  if (pane.tty && matches[0].tty && pane.tty !== matches[0].tty) {
    console.error(`ERROR: pane tty=${pane.tty} 与 iTerm tty=${matches[0].tty} 不一致，拒绝绑定。`);
    process.exitCode = 2;
    return;
  }

  const workspace = getConfiguredWorkspace();
  let parentId: string | null = null;
  let repoId = pane.repoId;
  let role: AgentRole = pane.role;
  const cwd = expandHome(pane.cwd);

  if (workspace) {
    const project = loadProjectRecord(workspace, pane.project);
    const task = project?.tasks.find((t) => t.version === pane.version);
    if (task && role !== 'main') {
      parentId = agentIdFor(pane.project, pane.version, 'main');
    }
    if (project && role !== 'main' && !repoId) {
      const repo = project.repos.find((r) => expandHome(r.path) === cwd);
      if (repo) {
        repoId = repo.id;
        role = repo.role;
      }
    }
  }

  const merged = upsertAgent({
    agentId: pane.agentId,
    project: pane.project,
    version: pane.version,
    repoId,
    role,
    cwd,
    parentId,
    sessionUuid: pane.sessionUuid,
    tty: matches[0].tty || pane.tty,
    runtime: runtimeId,
    threadId,
    bindAfter: 0,
    branch: gitBranch(cwd),
    registeredAt: 0,
    updatedAt: 0,
  });

  if (workspace && pane.project && pane.version) {
    const dir = versionDir(workspace, pane.project, pane.version);
    if (fs.existsSync(dir) && updateAgentsThread(dir, role, repoId, threadId, runtimeId)) {
      logEvent('agents_thread_updated', { agentId: pane.agentId, threadId });
    }
  }
  logEvent('bind', {
    agentId: pane.agentId,
    threadId,
    sessionUuid: pane.sessionUuid,
  });

  console.log(JSON.stringify(merged, null, 2));
  console.log(pc.green(`✔ 已绑定 ${pane.agentId} → ${threadId}`));
}
