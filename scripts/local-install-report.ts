// scripts/local-install-report.ts — 本机刷新动作提示矩阵与可读文本报告格式化

import type { RuntimeStateInspection } from '@ovsr/platform';
import type { PluginProfile } from '@ovsr/protocol';
import type { ReleaseBundleFile } from './bundle-manifest.ts';
import type { LockFileInspection } from './local-install-paths.ts';
import type { BundleChangeClass, SwapResult } from './local-install-swap.ts';

const MCP_OR_MANIFEST_FILES = new Set<ReleaseBundleFile>([
  'runtime/run-mcp.mjs',
  'mcp_config.json',
  'plugin.json',
]);

const DOCS_ONLY_FILES = new Set<ReleaseBundleFile>(['README.md', 'LICENSE', 'NOTICE']);

export interface LocalInstallReportData {
  readonly ok: boolean;
  readonly status: 'dry_run' | 'up_to_date' | 'applied' | 'failed';
  readonly profile: PluginProfile;
  readonly pluginName: string;
  readonly apply: boolean;
  readonly isCustomTarget: boolean;
  readonly targetPluginDir: string;
  readonly pluginDataDir: string;
  readonly sourceLabel: string;
  readonly sourceVersion?: string;
  readonly changeClass: BundleChangeClass;
  readonly changedFiles: readonly ReleaseBundleFile[];
  readonly filesApplied: boolean;
  readonly swapMode?: SwapResult['mode'];
  readonly rollbackStatus: SwapResult['rollbackStatus'];
  readonly drainedRunningSidecar: boolean;
  readonly postReleaseConflictDetected: boolean;
  readonly diagnosticCode?: string;
  readonly backupCleanupWarning?: string;
  readonly retainedBackupDir?: string;
  readonly runtimeStateStatus: RuntimeStateInspection['status'];
  readonly lockFileStatus: LockFileInspection['status'];
  readonly sidecarMutexHeldAtProbe: boolean | null;
  readonly dbExistsAtProbe: boolean;
  readonly blockingRunIds: readonly string[];
  readonly actionHints: readonly string[];
  readonly message: string;
}

/** 生成按最高优先级置顶的诚实生效动作提示矩阵。 */
export function buildActionHints(params: {
  readonly changeClass: BundleChangeClass;
  readonly changedFiles: readonly ReleaseBundleFile[];
  readonly postReleaseConflictDetected: boolean;
  readonly filesApplied: boolean;
  readonly apply: boolean;
}): readonly string[] {
  const hints: string[] = [];
  const dryRunDisclaimer =
    '当前为干跑预览：不替换目标插件目录、不发送排空请求、不执行业务写盘（assembleRelease 暂存与 SQLite 只读检查可能产生临时目录或 -wal/-shm 旁路文件）。';
  const withDryRunNote = (items: string[]): readonly string[] => {
    if (!params.apply && !params.filesApplied) {
      items.unshift(dryRunDisclaimer);
    }
    return items;
  };
  if (params.postReleaseConflictDetected) {
    hints.push('【高优告警】释放 Sidecar 内核锁后观察到并发占锁或运行态重现；磁盘文件已替换，但当前运行进程身份未核实，请关闭看板并在 Antigravity Desktop 中停用后重新启用插件。');
  }
  if (params.changeClass === 'no_change') {
    hints.push('磁盘 11 文件与源包字节完全一致（仅代表磁盘一致，不证明内存运行中进程已更新）。');
    return withDryRunNote(hints);
  }
  if (params.changeClass === 'first_install') {
    hints.push('首次安装/补齐必需文件：完成后请在 Antigravity Desktop → Installed 页面启用插件并打开看板做只读自检。');
    return withDryRunNote(hints);
  }

  const touchedMcpOrManifest = params.changedFiles.some((f) => MCP_OR_MANIFEST_FILES.has(f));
  const touchedSidecar = params.changedFiles.includes('runtime/run-sidecar.mjs');
  const touchedBoard = params.changedFiles.includes('dist/board.html');
  const touchedRulesOrSkills = params.changedFiles.some(
    (f) => f.startsWith('rules/') || f.startsWith('skills/'),
  );
  const onlyDocs = params.changedFiles.every((f) => DOCS_ONLY_FILES.has(f));

  if (touchedMcpOrManifest) {
    hints.push('涉及 MCP 入口或清单变更（run-mcp.mjs / mcp_config.json / plugin.json）：建议在维护窗口内关闭看板并停用/重新启用插件，重启生效前请勿调用 overseer_query。');
  } else if (touchedSidecar) {
    hints.push('涉及 Sidecar 入口变更（run-sidecar.mjs）：新后台会在下次按需拉起时加载新版；若面板显示异常请关闭看板并停用/重新启用插件。');
  }
  if (touchedBoard) {
    hints.push('涉及看板变更（dist/board.html）：重新打开看板面板即可加载新版界面。');
  }
  if (touchedRulesOrSkills) {
    hints.push('涉及规则或技能变更（rules/* / skills/*）：按宿主 Antigravity Desktop 的刷新机制加载生效（本工具不承诺下轮对话必然生效）。');
  }
  if (onlyDocs) {
    hints.push(
      params.filesApplied
        ? '仅文档变更（README.md / LICENSE / NOTICE）：已免排空原位更新，不影响运行中进程。'
        : '仅文档变更（README.md / LICENSE / NOTICE）：免排空原位更新，不影响运行中进程。',
    );
  }
  return withDryRunNote(hints);
}

/** 渲染本机刷新执行结果摘要（含阻塞 Run ID、诊断码、备份告警与动作提示）。 */
export function formatLocalInstallReport(result: LocalInstallReportData): string {
  const lines: string[] = [
    `[local-install] ${result.ok ? 'OK' : 'FAILED'} status=${result.status} profile=${result.profile} apply=${result.apply} changeClass=${result.changeClass}`,
    `  目标插件目录: ${result.targetPluginDir}${result.isCustomTarget ? ' (custom)' : ' (default)'}`,
    `  数据目录:     ${result.pluginDataDir}`,
    `  源包:         ${result.sourceLabel}${result.sourceVersion ? ` (v${result.sourceVersion})` : ''}`,
    `  变更文件数:   ${result.changedFiles.length}${result.changedFiles.length > 0 ? ` [${result.changedFiles.join(', ')}]` : ''}`,
    `  已写盘:       ${result.filesApplied}${result.swapMode ? ` (mode=${result.swapMode}, rollback=${result.rollbackStatus})` : ''}`,
    `  运行态/锁:    runtime=${result.runtimeStateStatus}, lock=${result.lockFileStatus}, sidecarMutexHeld=${result.sidecarMutexHeldAtProbe === null ? 'not_probed' : String(result.sidecarMutexHeldAtProbe)}, dbExists=${result.dbExistsAtProbe}`,
  ];
  if (result.blockingRunIds.length > 0) lines.push(`  阻塞 Run:     [${result.blockingRunIds.join(', ')}]`);
  if (result.diagnosticCode) lines.push(`  诊断码:       ${result.diagnosticCode}`);
  if (result.backupCleanupWarning) lines.push(`  备份告警:     ${result.backupCleanupWarning}`);
  if (result.message) lines.push(`  说明:         ${result.message}`);
  if (result.actionHints.length > 0) {
    lines.push('  后续提示:');
    for (const hint of result.actionHints) lines.push(`    - ${hint}`);
  }
  return lines.join('\n');
}
