import fs from 'fs';
import path from 'path';
import { projectDir, projectVersionsDir, versionDir, versionTemplateDir } from './paths';
import { isoNow } from './store';

/** 内置项目模板目录：仓库根目录下的 templates/aw/project。 */
export function projectTemplateRoot(): string {
  return path.resolve(__dirname, '..', '..', '..', 'templates', 'aw', 'project');
}

export function todayDateString(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function copyDirRecursive(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.DS_Store')
      continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(from, to);
    else fs.copyFileSync(from, to);
  }
}

export interface PlaceholderValues {
  project: string;
  description?: string;
  version?: string;
}

export function replacePlaceholders(text: string, values: PlaceholderValues): string {
  const date = todayDateString();
  let out = text
    .replace(/<project>/g, values.project)
    .replace(/<description>/g, values.description ?? '')
    .replace(/<date>/g, date);
  if (values.version) {
    out = out.replace(/<version>/g, values.version).replace(/TODO 版本/g, `${values.version} 版本`);
  }
  return out;
}

function replacePlaceholdersInDir(dir: string, values: PlaceholderValues): void {
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      try {
        const text = fs.readFileSync(full, 'utf8');
        fs.writeFileSync(full, replacePlaceholders(text, values), 'utf8');
      } catch {
        // 非文本文件跳过
      }
    }
  };
  walk(dir);
}

/** 从内置模板创建 `<workspace>/projects/<project>` 骨架。 */
export function writeProjectSkeleton(
  workspace: string,
  project: string,
  description: string,
): string {
  const root = projectTemplateRoot();
  if (!fs.existsSync(root)) {
    throw new Error(`找不到内置项目模板：${root}`);
  }
  const target = projectDir(workspace, project);
  if (fs.existsSync(target)) {
    throw new Error(`项目目录已存在：${target}`);
  }
  copyDirRecursive(root, target);
  replacePlaceholdersInDir(target, { project, description });
  fs.mkdirSync(projectVersionsDir(workspace, project), { recursive: true });
  return target;
}

export function renderVersionReadme(
  project: string,
  version: string,
  description: string,
  date: string = todayDateString(),
): string {
  return `# ${project} ${version}

- 主题：${description}
- 状态：需求规划中
- 最近更新：${date}

## 目标

${description}

## 文档入口

- [需求文档](需求文档/README.md)（唯一有效产品基线，仅用户可写）
- [技术方案](技术方案/README.md)
- [任务通讯](任务通讯/README.md)
- [验收记录](验收记录/README.md)
- [上线准备](上线准备/README.md)

## 关键口径

- 接口契约以 Apifox 为准。
- 需求文档只由用户维护；技术方案由主 Agent 与用户确认后执行。

## 最近更新

- ${date}：由 \`cli aw task new\` 从 \`_template/\` 初始化版本目录。
`;
}

/** 从 `<project>/_template/` 复制出版本目录，并替换占位符。 */
export function bootstrapVersionDir(
  workspace: string,
  project: string,
  version: string,
  description: string,
): string {
  const dst = versionDir(workspace, project, version);
  const src = versionTemplateDir(workspace, project);
  if (fs.existsSync(dst)) return dst;
  if (!fs.existsSync(src)) {
    throw new Error(`版本目录不存在，且找不到模板目录：${src}`);
  }
  copyDirRecursive(src, dst);
  replacePlaceholdersInDir(dst, { project, version, description });
  const readme = path.join(dst, 'README.md');
  fs.writeFileSync(readme, renderVersionReadme(project, version, description), 'utf8');
  try {
    fs.chmodSync(path.join(dst, '任务通讯'), 0o700);
  } catch {
    // 模板可能被裁剪过，忽略
  }
  return dst;
}

export function makeProjectRecord(
  id: string,
  description: string,
): {
  schemaVersion: 1;
  id: string;
  description: string;
  createdAt: string;
  repos: [];
  tasks: [];
} {
  return {
    schemaVersion: 1,
    id,
    description,
    createdAt: isoNow(),
    repos: [],
    tasks: [],
  };
}
