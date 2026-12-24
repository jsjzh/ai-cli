import fs from 'fs';
import pc from 'picocolors';
import { buildDoctorReport } from '../../utils/aw/doctor';
import { AW_JSON_SCHEMA_VERSION, emitJson } from '../../utils/aw/json';
import { parseArgs, requireWorkspace } from '../../utils/aw/workspace';

const ICON = { ok: '✔', warn: '⚠', error: '✖' } as const;
const COLOR = { ok: pc.green, warn: pc.yellow, error: pc.red } as const;

export default async function doctor(args: string[] = []): Promise<void> {
  const { flags } = parseArgs(args);
  const json = Boolean(flags.json);
  const workspace = await requireWorkspace();
  if (!fs.existsSync(workspace)) {
    const message = `workspace 不存在：${workspace}`;
    if (json) {
      emitJson({
        schemaVersion: AW_JSON_SCHEMA_VERSION,
        workspace,
        ok: false,
        summary: { errors: 1, warnings: 0 },
        checks: [{ name: 'workspace', status: 'error', detail: message }],
        error: { code: 'workspace_missing', message },
      });
    } else {
      console.log(pc.red(`✖ ${message}`));
    }
    process.exitCode = 1;
    return;
  }
  const report = buildDoctorReport({ workspace });
  const errors = report.checks.filter((c) => c.status === 'error').length;
  const warns = report.checks.filter((c) => c.status === 'warn').length;
  if (json) {
    emitJson({
      schemaVersion: AW_JSON_SCHEMA_VERSION,
      workspace,
      ok: report.ok,
      summary: { errors, warnings: warns },
      checks: report.checks,
    });
    if (!report.ok) process.exitCode = 1;
    return;
  }
  console.log(pc.bold(pc.cyan(`\naw doctor · ${workspace}\n`)));
  for (const check of report.checks) {
    const colored = COLOR[check.status](`${ICON[check.status]} ${check.name}`);
    console.log(`${colored}  ${pc.dim(check.detail)}`);
  }
  console.log('');
  if (report.ok) {
    console.log(pc.green(`✔ 体检通过（${warns} 个警告）`));
  } else {
    console.log(pc.red(`✖ 体检发现 ${errors} 个错误、${warns} 个警告`));
    process.exitCode = 1;
  }
}
