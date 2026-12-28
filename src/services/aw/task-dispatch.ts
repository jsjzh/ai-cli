import crypto from 'crypto';
import fs from 'fs';
import pc from 'picocolors';
import { agentIdFor } from '../../utils/aw/agents';
import { SEND_DEFAULT_WAIT_SECONDS, sendAgentMessage } from '../../utils/aw/communication';
import { appendReportReceipt, HandoffPaths, prepareHandoff } from '../../utils/aw/handoff';
import { AW_JSON_SCHEMA_VERSION, emitJson, isoFromSeconds } from '../../utils/aw/json';
import { getErrorMessage } from '../../utils/exec';
import { expandHome } from '../../utils/aw/paths';
import { loadProjectRecord, loadRegistry, upsertAgent } from '../../utils/aw/store';
import { AgentDispatch } from '../../utils/aw/types';
import { parseSecondsFlag } from '../../utils/aw/wait';
import { parseArgs, requireWorkspace } from '../../utils/aw/workspace';

const USAGE =
  '用法：cli aw task dispatch <project>/<version> <repoId> --brief <path> [--wait] [--timeout <s>] [--json]';

/** 子 Agent 派发 prompt：只暴露 /tmp handoff 路径，不暴露 workspace 文档中心路径。 */
export function buildDispatchPrompt(paths: HandoffPaths): string {
  return (
    `主 Agent 已下发本仓库任务。请先读 ${paths.briefPath}，按 brief 完成实现、测试、自动 commit 与 push；` +
    `完成后把回执（改动文件、commit hash、测试结果、接口或数据库变化、遗留风险）追加写入 ${paths.reportPath}，再简明汇报。` +
    '只使用本 handoff 目录内的 brief.md / report.md，不要读取文档中心的其他文件。'
  );
}

export function buildDispatchReceipt(options: {
  dispatchId: string;
  sentAt: number;
  paths: HandoffPaths;
}): string {
  return [
    '## 派发记录',
    '',
    `- dispatchId: ${options.dispatchId}`,
    `- 下发时间: ${new Date(options.sentAt * 1000).toISOString()}`,
    `- handoff: ${options.paths.handoffPath}`,
    `- brief: ${options.paths.briefPath}`,
    '',
    '## 子 Agent 回执',
    '',
    '（请在下方补充改动文件、commit hash、测试结果、接口或数据库变化、遗留风险）',
  ].join('\n');
}

export default async function taskDispatch(args: string[] = []): Promise<void> {
  const workspace = await requireWorkspace();
  const { positional, flags } = parseArgs(args);
  const json = Boolean(flags.json);
  const rawTarget = positional[0] ?? null;
  const repoId = positional[1] ?? '';
  const log = (text: string): void => {
    if (json) console.error(text);
    else console.log(text);
  };

  const fail = (code: string, message: string): void => {
    if (json) {
      emitJson({
        schemaVersion: AW_JSON_SCHEMA_VERSION,
        target: rawTarget,
        repoId: repoId || null,
        status: 'error',
        error: { code, message },
      });
    } else {
      console.log(pc.red(`✖ ${message}`));
    }
    process.exitCode = 1;
  };

  if (!rawTarget || !repoId) {
    fail('invalid_args', USAGE);
    return;
  }
  if (typeof flags.brief !== 'string' || !flags.brief.trim()) {
    fail('missing_brief', `缺少 --brief <path>。${USAGE}`);
    return;
  }
  const parts = rawTarget.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    fail('invalid_target', '目标格式应为 <project>/<version>');
    return;
  }
  const [projectId, version] = parts;

  const project = loadProjectRecord(workspace, projectId);
  if (!project) {
    fail('project_not_found', `找不到项目记录：${projectId}`);
    return;
  }
  const task = project.tasks.find((item) => item.version === version);
  if (!task) {
    fail('version_not_found', `找不到版本记录：${projectId}/${version}`);
    return;
  }
  if (task.doneAt) {
    fail('task_done', `任务 ${projectId}/${version} 已完成，不能再派发。`);
    return;
  }
  const repo = project.repos.find((item) => item.id === repoId);
  if (!repo) {
    fail('repo_not_found', `项目 ${projectId} 里找不到仓库登记：${repoId}`);
    return;
  }
  if (!task.repos.includes(repoId)) {
    fail('repo_not_in_task', `仓库 ${repoId} 不在版本 ${version} 的参与仓库里。`);
    return;
  }

  const briefSource = expandHome(flags.brief.trim());
  if (!fs.existsSync(briefSource) || !fs.statSync(briefSource).isFile()) {
    fail('brief_not_found', `找不到 brief 文件：${briefSource}`);
    return;
  }

  const timeoutSeconds = parseSecondsFlag(flags.timeout, SEND_DEFAULT_WAIT_SECONDS, 0);
  if (timeoutSeconds === null) {
    fail('invalid_flag', '--timeout 必须是非负整数秒（0 表示不设上限）。');
    return;
  }

  const agentId = agentIdFor(project.id, version, repo.role, repoId);
  const agent = loadRegistry().agents[agentId];
  if (!agent) {
    fail(
      'agent_not_found',
      `找不到仓库 ${repoId} 对应的子 Agent：${agentId}；先执行 cli aw task open ${projectId}/${version}`,
    );
    return;
  }

  let paths: HandoffPaths;
  try {
    paths = prepareHandoff({
      project: project.id,
      version,
      repoId,
      briefSource,
    });
  } catch (error) {
    fail('handoff_failed', getErrorMessage(error));
    return;
  }

  const prompt = buildDispatchPrompt(paths);
  let result: Awaited<ReturnType<typeof sendAgentMessage>>;
  try {
    result = await sendAgentMessage(agent, prompt, {
      waitForIdle: Boolean(flags.wait),
      timeoutSeconds,
      workspace,
      onProgress: (message) => log(pc.dim(message)),
    });
  } catch (error) {
    fail('send_failed', `派发任务失败：${getErrorMessage(error)}`);
    return;
  }

  const ok = result.status === 'sent';
  let dispatchId: string | null = null;
  if (ok) {
    dispatchId = crypto.randomUUID();
    const sentAt = result.sentAt ?? Math.floor(Date.now() / 1000);
    const latest = loadRegistry().agents[agent.agentId] ?? agent;
    const dispatch: AgentDispatch = {
      id: dispatchId,
      kind: 'task',
      status: 'accepted',
      project: project.id,
      version,
      repoId,
      handoffPath: paths.handoffPath,
      briefPath: paths.briefPath,
      reportPath: paths.reportPath,
      topic: paths.topic,
      sentAt,
      ...(result.confirmedAt ? { confirmedAt: result.confirmedAt } : {}),
    };
    upsertAgent({ ...latest, dispatch });
    appendReportReceipt(paths.reportPath, buildDispatchReceipt({ dispatchId, sentAt, paths }));
  } else if (result.sentAt) {
    // 已向终端写入但未确认进入新轮次（unconfirmed / send_failed）：记为 failed，task wait 会转 attention。
    dispatchId = crypto.randomUUID();
    const latest = loadRegistry().agents[agent.agentId] ?? agent;
    const dispatch: AgentDispatch = {
      id: dispatchId,
      kind: 'task',
      status: 'failed',
      project: project.id,
      version,
      repoId,
      handoffPath: paths.handoffPath,
      briefPath: paths.briefPath,
      reportPath: paths.reportPath,
      topic: paths.topic,
      sentAt: result.sentAt,
    };
    upsertAgent({ ...latest, dispatch });
  }

  if (json) {
    emitJson({
      schemaVersion: AW_JSON_SCHEMA_VERSION,
      target: rawTarget,
      repoId,
      agentId: agent.agentId,
      status: result.status,
      dispatchId,
      handoff: {
        topic: paths.topic,
        path: paths.handoffPath,
        briefPath: paths.briefPath,
        reportPath: paths.reportPath,
      },
      sentAt: isoFromSeconds(result.sentAt),
      confirmedAt: isoFromSeconds(result.confirmedAt),
      turnId: result.turnId ?? null,
      ...(ok ? {} : { error: { code: result.status, message: result.message } }),
    });
  } else if (ok) {
    console.log(pc.green(`✔ ${result.message}`));
    console.log(pc.dim(`  brief: ${paths.briefPath}`));
    console.log(pc.dim(`  report: ${paths.reportPath}`));
    console.log(
      pc.dim(`  完成后用 cli aw task wait ${projectId}/${version} --json 等待并核对回执。`),
    );
  } else {
    console.log(pc.red(`✖ ${result.message}`));
  }
  if (!ok) process.exitCode = 1;
}
