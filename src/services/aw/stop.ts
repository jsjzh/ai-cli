import pc from 'picocolors';
import { LAUNCHD_LABEL } from '../../utils/aw/paths';
import { stopWatchdog } from '../../utils/aw/launchd';

export default async function stop(): Promise<void> {
  try {
    const { plistFile, removed } = stopWatchdog();
    console.log(pc.green(`✔ 已停止 launchd 服务 ${LAUNCHD_LABEL}`));
    console.log(
      pc.dim(removed ? `已删除 plist：${plistFile}` : '未找到 plist（服务可能本来就未安装）'),
    );
  } catch (error) {
    console.log(
      pc.red(`✖ 停止看护服务失败：${error instanceof Error ? error.message : String(error)}`),
    );
    process.exitCode = 1;
  }
}
