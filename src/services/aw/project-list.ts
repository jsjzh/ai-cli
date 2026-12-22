import Table from 'cli-table3';
import pc from 'picocolors';
import { listProjectRecords } from '../../utils/aw/store';
import { REPO_ROLE_LABELS } from '../../utils/aw/types';
import { requireWorkspace } from '../../utils/aw/workspace';

export default async function projectList(): Promise<void> {
  const workspace = await requireWorkspace();
  const projects = listProjectRecords(workspace);
  if (projects.length === 0) {
    console.log(pc.yellow('还没有项目。先执行 cli aw project init 创建。'));
    return;
  }

  for (const project of projects) {
    console.log(pc.bold(pc.cyan(`\n${project.id}`)));
    console.log(pc.dim(project.description || '(无描述)'));
    if (project.repos.length === 0) {
      console.log(pc.yellow('  (尚未登记仓库，执行 cli aw project add 添加)'));
      continue;
    }
    const table = new Table({
      head: ['仓库 ID', '角色', '仓库路径', '默认分支', '端口'],
      style: { head: ['cyan', 'bold'], border: ['gray'] },
    });
    for (const repo of project.repos) {
      table.push([
        repo.id,
        REPO_ROLE_LABELS[repo.role] ?? repo.role,
        repo.path,
        repo.defaultBranch || '-',
        repo.port == null ? '-' : String(repo.port),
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
