import fs from 'fs';
import pc from 'picocolors';
import { buildDoctorReport } from '../../utils/aw/doctor';
import { requireWorkspace } from '../../utils/aw/workspace';

const ICON = { ok: '✔', warn: '⚠', error: '✖' } as const;
const COLOR = { ok: pc.green, warn: pc.yellow, error: pc.red } as const;

export default async function doctor(): Promise<void> {
  const workspace = await requireWorkspace();
  if (!fs.existsSync(workspace)) {
    console.log(pc.red(`✖ workspace 不存在：${workspace}`));
    process.exitCode = 1;
    return;
  }
  const report = buildDoctorReport({ workspace });
  console.log(pc.bold(pc.cyan(`\naw doctor · ${workspace}\n`)));
  for (const check of report.checks) {
    const colored = COLOR[check.status](`${ICON[check.status]} ${check.name}`);
    console.log(`${colored}  ${pc.dim(check.detail)}`);
  }
  const errors = report.checks.filter((c) => c.status === 'error').length;
  const warns = report.checks.filter((c) => c.status === 'warn').length;
  console.log('');
  if (report.ok) {
    console.log(pc.green(`✔ 体检通过（${warns} 个警告）`));
  } else {
    console.log(pc.red(`✖ 体检发现 ${errors} 个错误、${warns} 个警告`));
    process.exitCode = 1;
  }
}
