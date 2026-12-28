import fs from 'fs';
import path from 'path';
import { getErrorMessage } from '../exec';

/** handoff 临时目录权限：仅当前用户可读写。 */
export const HANDOFF_DIR_MODE = 0o700;

/** 默认临时根目录：固定 /tmp（macOS 的 os.tmpdir() 会落到 /var/folders/...）。 */
export const HANDOFF_DEFAULT_TMP_ROOT = '/tmp';

function assertSafeSegment(value: string, label: string): string {
  const trimmed = (value ?? '').trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..')
  ) {
    throw new Error(`${label} 不能包含路径穿越字符：${value}`);
  }
  return trimmed;
}

/** 清洗 topic（brief 父目录名）：去掉路径分隔符与 ..，保留中文、字母、数字、-_.。 */
export function sanitizeHandoffTopic(raw: string): string {
  let value = (raw ?? '').trim();
  value = value.replace(/[\\/]+/g, '-');
  value = value.replace(/\.\.+/g, '.');
  value = value.replace(/[^\p{L}\p{N}._-]+/gu, '-');
  value = value.replace(/^[-.]+|[-.]+$/g, '');
  if (!value || value === '.' || value === '..') return 'task';
  return value.slice(0, 80);
}

/** topic 从 brief 文件父目录名推导。 */
export function handoffTopicFromBrief(briefPath: string): string {
  return sanitizeHandoffTopic(path.basename(path.dirname(path.resolve(briefPath))));
}

export function handoffRoot(
  project: string,
  version: string,
  tmpRoot: string = HANDOFF_DEFAULT_TMP_ROOT,
): string {
  return path.join(
    tmpRoot,
    `${assertSafeSegment(project, 'project')}-handoff`,
    assertSafeSegment(version, 'version'),
  );
}

export function handoffDir(
  project: string,
  version: string,
  topic: string,
  repoId: string,
  tmpRoot: string = HANDOFF_DEFAULT_TMP_ROOT,
): string {
  return path.join(
    handoffRoot(project, version, tmpRoot),
    sanitizeHandoffTopic(topic),
    assertSafeSegment(repoId, 'repoId'),
  );
}

export interface HandoffPaths {
  topic: string;
  handoffPath: string;
  briefPath: string;
  reportPath: string;
}

export interface PrepareHandoffOptions {
  project: string;
  version: string;
  repoId: string;
  briefSource: string;
  topic?: string;
  tmpRoot?: string;
}

/**
 * 把 brief.md 复制到 `/tmp/<project>-handoff/<version>/<topic>/<repoId>/`，
 * 并创建一个空白 report.md。不复制内部 README.md；不覆盖已有非空 report.md。
 */
export function prepareHandoff(options: PrepareHandoffOptions): HandoffPaths {
  const briefSource = path.resolve(options.briefSource);
  if (!fs.existsSync(briefSource) || !fs.statSync(briefSource).isFile()) {
    throw new Error(`brief 文件不存在：${briefSource}`);
  }
  const topic = sanitizeHandoffTopic(options.topic ?? handoffTopicFromBrief(briefSource));
  const handoffPath = handoffDir(
    options.project,
    options.version,
    topic,
    options.repoId,
    options.tmpRoot,
  );
  fs.mkdirSync(handoffPath, { recursive: true, mode: HANDOFF_DIR_MODE });
  fs.chmodSync(handoffPath, HANDOFF_DIR_MODE);

  const briefPath = path.join(handoffPath, 'brief.md');
  const reportPath = path.join(handoffPath, 'report.md');
  fs.copyFileSync(briefSource, briefPath);
  if (!fs.existsSync(reportPath)) {
    fs.writeFileSync(reportPath, '', { encoding: 'utf8', mode: 0o600 });
  }
  return { topic, handoffPath, briefPath, reportPath };
}

/** 把派发信息追加到 report.md；已有内容（子 Agent 回执）时只追加、不覆盖。 */
export function appendReportReceipt(reportPath: string, receipt: string): void {
  const body = receipt.trim();
  if (!body) return;
  const existing = fs.existsSync(reportPath) ? fs.readFileSync(reportPath, 'utf8') : '';
  if (!existing.trim()) {
    fs.writeFileSync(reportPath, `${body}\n`, 'utf8');
    return;
  }
  const separator = existing.endsWith('\n') ? '\n' : '\n\n';
  fs.appendFileSync(reportPath, `${separator}${body}\n`, 'utf8');
}

export interface CleanupHandoffResult {
  removed: boolean;
  path: string;
  error?: string;
}

/** task done 成功收尾时清理 `/tmp/<project>-handoff/<version>/`；失败路径保留现场。 */
export function cleanupHandoff(
  project: string,
  version: string,
  tmpRoot: string = HANDOFF_DEFAULT_TMP_ROOT,
): CleanupHandoffResult {
  let target: string;
  try {
    target = handoffRoot(project, version, tmpRoot);
  } catch (error) {
    return { removed: false, path: '', error: getErrorMessage(error) };
  }
  const projectRoot = path.dirname(target);
  if (!fs.existsSync(target)) return { removed: false, path: target };
  try {
    fs.rmSync(target, { recursive: true, force: true });
    try {
      if (fs.readdirSync(projectRoot).length === 0) fs.rmdirSync(projectRoot);
    } catch {
      // 清理空的 project 级目录失败不影响结果
    }
    return { removed: true, path: target };
  } catch (error) {
    return { removed: false, path: target, error: getErrorMessage(error) };
  }
}
