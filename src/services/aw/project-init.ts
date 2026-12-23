import fs from 'fs';
import inquirer from 'inquirer';
import pc from 'picocolors';
import { projectDir, projectRecordPath } from '../../utils/aw/paths';
import { saveProjectRecord } from '../../utils/aw/store';
import { makeProjectRecord, writeProjectSkeleton } from '../../utils/aw/templates';
import { requireWorkspace } from '../../utils/aw/workspace';

const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export default async function projectInit(): Promise<void> {
  const workspace = await requireWorkspace();
  const { projectId } = await inquirer.prompt([
    {
      type: 'input',
      name: 'projectId',
      message: '项目 ID（小写字母、数字、连字符）',
      validate: (input: string) => {
        const value = input.trim();
        if (!PROJECT_ID_RE.test(value)) return '只能包含小写字母、数字和连字符，且以字母或数字开头';
        if (fs.existsSync(projectDir(workspace, value))) return '项目目录已存在';
        if (fs.existsSync(projectRecordPath(workspace, value))) return '项目记录已存在';
        return true;
      },
    },
  ]);
  const id = String(projectId).trim();
  const { displayName } = await inquirer.prompt([
    {
      type: 'input',
      name: 'displayName',
      message: '项目短名（用于菜单和列表展示）',
      default: id,
      validate: (input: string) => (input.trim() ? true : '不能为空'),
    },
  ]);
  const { description } = await inquirer.prompt([
    {
      type: 'input',
      name: 'description',
      message: '项目描述（会写入 README.md）',
      validate: (input: string) => (input.trim() ? true : '不能为空'),
    },
  ]);

  const display = String(displayName).trim() || id;
  const desc = String(description).trim();
  const target = writeProjectSkeleton(workspace, id, desc, display);
  saveProjectRecord(workspace, makeProjectRecord(id, desc, display));

  console.log(pc.green(`✔ 已创建项目 ${display}（${id}）：${target}`));
  console.log(pc.dim('下一步：cli aw project add 登记前后端仓库，然后 cli aw task new 新建版本。'));
}
