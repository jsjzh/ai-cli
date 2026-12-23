import fs from 'fs';
import path from 'path';
import { projectDir, projectVersionsDir, versionDir, versionTemplateDir } from './paths';
import { isoNow } from './store';
import { ProjectRecord } from './types';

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

function replacePlaceholdersInDir(
  dir: string,
  values: PlaceholderValues,
  exclude: string[] = [],
): void {
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (current === dir && exclude.includes(entry.name)) continue;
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
  displayName = project,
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
  // _template 保留原始占位符，等创建版本时再按目标版本填充。
  replacePlaceholdersInDir(target, { project: displayName, description }, ['_template']);
  fs.mkdirSync(projectVersionsDir(workspace, project), { recursive: true });
  return target;
}

/** 从 `<project>/_template/` 复制出版本目录，并替换占位符。 */
export function bootstrapVersionDir(
  workspace: string,
  project: string,
  version: string,
  description: string,
  displayName = project,
): string {
  const dst = versionDir(workspace, project, version);
  const src = versionTemplateDir(workspace, project);
  if (fs.existsSync(dst)) return dst;
  if (!fs.existsSync(src)) {
    throw new Error(`版本目录不存在，且找不到模板目录：${src}`);
  }
  copyDirRecursive(src, dst);
  replacePlaceholdersInDir(dst, { project: displayName, version, description });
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
  displayName = id,
): ProjectRecord {
  return {
    schemaVersion: 2,
    id,
    displayName: displayName.trim() || id,
    description,
    createdAt: isoNow(),
    repos: [],
    tasks: [],
  };
}
