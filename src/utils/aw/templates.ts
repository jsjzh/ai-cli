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

const TASK_WAIT_GUIDANCE =
  '- 主 Agent 的只读查询优先使用 `cli aw status <project>/<version> --json`、`cli aw task list --json`（含 phase / warmup / dispatch）；需要给某个 Agent 发消息用 `cli aw message send <agentId> --text <内容> --wait --json`。' +
  '\n- 子 Agent 由 aw 自动预热、自动绑定会话 ID：不要读屏、不要手写 AppleScript、不要手动复制 handoff 文件；`awaiting_input` 或 `bound:false` 先等自动补绑，不要反复排查。' +
  '\n- 首次下发用 `cli aw task dispatch <project>/<version> <repoId> --brief <任务包 brief.md 路径> --wait --json`：aw 会把 brief 复制到 /tmp handoff 并发送派发 prompt；' +
  '下发后用 `cli aw task wait <project>/<version> --json` 执行真实阻塞等待（进度走 stderr，stdout 只输出最终结果），`task wait` 只等待已 dispatch 的子 Agent；' +
  '若 shell 工具返回仍在运行的会话，继续等待该会话退出，不能把“命令已启动”当成等待完成。';

function injectTaskWaitGuidance(versionDirectory: string): void {
  const file = path.join(versionDirectory, 'AGENTS.md');
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  if (text.includes('cli aw task dispatch')) return;

  const existingLines = text.split('\n');
  // 旧版注入的等待引导行：就地替换，避免出现两条重复的等待指引。
  const legacyIndex = existingLines.findIndex((line) =>
    line.startsWith('- 主 Agent 的只读查询优先使用'),
  );
  if (legacyIndex >= 0) {
    existingLines.splice(legacyIndex, 1, ...TASK_WAIT_GUIDANCE.split('\n'));
    fs.writeFileSync(file, existingLines.join('\n'), 'utf8');
    return;
  }

  const lines = existingLines;
  const sectionStart = lines.findIndex((line) => line.trim() === '## 任务编排');
  if (sectionStart >= 0) {
    let sectionEnd = sectionStart + 1;
    while (sectionEnd < lines.length && !lines[sectionEnd].startsWith('## ')) sectionEnd++;
    const genericWait = lines.findIndex(
      (line, index) =>
        index > sectionStart && index < sectionEnd && line.includes('确认子 Agent 已进入执行后'),
    );
    const dispatchCheck = lines.findIndex(
      (line, index) =>
        index > sectionStart &&
        index < sectionEnd &&
        line.startsWith('- 下发后必须确认子 Agent 真正进入执行'),
    );
    let insertAt =
      genericWait >= 0 ? genericWait + 1 : dispatchCheck >= 0 ? dispatchCheck + 1 : sectionEnd;
    if (insertAt === sectionEnd) {
      while (insertAt > sectionStart + 1 && lines[insertAt - 1].trim() === '') insertAt--;
    }
    lines.splice(insertAt, 0, TASK_WAIT_GUIDANCE);
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    return;
  }

  fs.writeFileSync(file, `${text.trimEnd()}\n\n## 等待子 Agent\n${TASK_WAIT_GUIDANCE}\n`, 'utf8');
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
  injectTaskWaitGuidance(dst);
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
