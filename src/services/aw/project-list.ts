import Table from 'cli-table3';
import pc from 'picocolors';
import { AW_JSON_SCHEMA_VERSION, emitJson, projectJson } from '../../utils/aw/json';
import { listProjectRecords } from '../../utils/aw/store';
import { REPO_ROLE_LABELS } from '../../utils/aw/types';
import { parseArgs, requireWorkspace } from '../../utils/aw/workspace';

export default async function projectList(args: string[] = []): Promise<void> {
  const { flags } = parseArgs(args);
  const json = Boolean(flags.json);
  const workspace = await requireWorkspace();
  const projects = listProjectRecords(workspace);
  if (json) {
    emitJson({
      schemaVersion: AW_JSON_SCHEMA_VERSION,
      workspace,
      projects: projects.map((project) => projectJson(workspace, project)),
    });
    return;
  }
  if (projects.length === 0) {
    console.log(pc.yellow('还没有项目。先执行 cli aw project init 创建。'));
    return;
  }

  for (const project of projects) {
    const title =
      project.displayName && project.displayName !== project.id
        ? `${project.displayName}（${project.id}）`
        : project.id;
    console.log(pc.bold(pc.cyan(`\n${title}`)));
    console.log(pc.dim(project.description || '(无描述)'));
    if (project.repos.length === 0) {
      console.log(pc.yellow('  (尚未登记仓库，执行 cli aw project add 添加)'));
      continue;
    }
    const table = new Table({
      head: ['仓库 ID', '角色', '仓库路径', '默认分支'],
      style: { head: ['cyan', 'bold'], border: ['gray'] },
    });
    for (const repo of project.repos) {
      table.push([
        repo.id,
        REPO_ROLE_LABELS[repo.role] ?? repo.role,
        repo.path,
        repo.defaultBranch || '-',
      ]);
    }
    console.log(table.toString());
    if (project.tasks.length > 0) {
      console.log(
        pc.dim(
          `版本：${project.tasks
            .map((t) => `${t.version}（${t.repos.join(', ') || '无仓库'}）`)
            .join('；')}`,
        ),
      );
    }
  }
}
