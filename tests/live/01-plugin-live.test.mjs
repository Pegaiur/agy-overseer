// 实机分层只读烟测：严格按 L1（磁盘安装）→ L2（运行中 Sidecar）→ L3（已安装入口独立 MCP 冷启）逐层验收；
// 独立运行不安装、不重载、不调用 LS、不读生产业务/策略数据；L4（AGY 当前会话工具契约）以 diagnostic 单列待核实。
import assert from 'node:assert/strict';
import test from 'node:test';
import { IPC_MAJOR, OVERSEER_VERSION } from '../../src/shared/contract.mjs';
import {
  LiveStageError,
  probeInstalledMcp,
  verifyInstall,
  verifySidecar,
} from '../../scripts/live.mjs';

function formatSafeFailureDiag(stage, err) {
  if (err instanceof LiveStageError) {
    const parts = [`stage=${stage}`, `code=${err.code}`, `exitCode=${err.exitCode}`];
    if (err.step) parts.push(`step=${err.step}`);
    if (err.httpStatus !== undefined) parts.push(`httpStatus=${err.httpStatus}`);
    if (err.remoteCode) parts.push(`remoteCode=${err.remoteCode}`);
    if (err.errno) parts.push(`errno=${err.errno}`);
    if (err.artifact) parts.push(`artifact=${err.artifact}`);
    if (err.version) parts.push(`version=${err.version}`);
    return parts.join(' ');
  }
  return `stage=${stage} code=INTERNAL exitCode=1`;
}

test(`v${OVERSEER_VERSION} 实机分层只读烟测（L1 磁盘安装 → L2 运行中 Sidecar → L3 冷启 MCP；L4 宿主待核实）`, async (t) => {
  let l1Passed = false;
  let l2Passed = false;
  let l1Result = null;

  await t.test('L1 磁盘安装核验（统一静态单层目录、清单、规则、Skill、无代理残留、产物与启动声明）', (sub) => {
    try {
      l1Result = verifyInstall({ expectedVersion: OVERSEER_VERSION });
      assert.equal(l1Result.ok, true);
      assert.equal(l1Result.version, OVERSEER_VERSION);
      l1Passed = true;
      sub.diagnostic(`stage=verify-install status=ok version=${l1Result.version}`);
    } catch (err) {
      sub.diagnostic(formatSafeFailureDiag('verify-install', err));
      throw new assert.AssertionError({
        message: err instanceof LiveStageError
          ? `L1 磁盘安装核验失败（${err.code}）：${err.message}`
          : 'L1 磁盘安装核验失败（INTERNAL）。',
      });
    }
  });

  await t.test('L2 Sidecar 核验（v4.x 按需懒起语义：允许离线待首次调用拉起；在线须为 ipcMajor: 4 且版本匹配）', async (sub) => {
    if (!l1Passed) {
      sub.diagnostic('stage=verify-sidecar status=skipped reason=prerequisite_L1_failed');
      sub.skip('前置 L1 未通过，未运行 L2');
      return;
    }
    try {
      const l2 = await verifySidecar({ expectedVersion: OVERSEER_VERSION, allowOffline: true });
      assert.equal(l2.ok, true);
      if (l2.offline === true) {
        l2Passed = true;
        sub.diagnostic('stage=verify-sidecar status=ok offline=true reason=lazy_start_pending');
        return;
      }
      assert.equal(l2.ipcMajor, IPC_MAJOR);
      assert.equal(l2.ready, true);
      assert.equal(l2.draining, false);
      assert.equal(l2.version, OVERSEER_VERSION);
      l2Passed = true;
      sub.diagnostic(`stage=verify-sidecar status=ok offline=false ipcMajor=${l2.ipcMajor} version=${l2.version} ready=true draining=false`);
    } catch (err) {
      sub.diagnostic(formatSafeFailureDiag('verify-sidecar', err));
      throw new assert.AssertionError({
        message: err instanceof LiveStageError
          ? `L2 Sidecar 核验失败（${err.code}）：${err.message}`
          : 'L2 Sidecar 核验失败（INTERNAL）。',
      });
    }
  });

  await t.test('L3 已安装入口独立 MCP 冷启探针（隔离夹具 + 协议版本 + 全量 10 工具 Schema 契约）', async (sub) => {
    if (!l1Passed || !l2Passed) {
      sub.diagnostic('stage=verify-mcp status=skipped reason=prerequisite_failed');
      sub.skip('前置 L1/L2 未通过，未运行 L3');
      return;
    }
    try {
      const l3 = await probeInstalledMcp({
        installedDirOverride: l1Result?.installedDir,
        expectedVersion: OVERSEER_VERSION,
      });
      assert.equal(l3.ok, true);
      assert.equal(l3.version, OVERSEER_VERSION);
      assert.deepEqual(l3.tools, [
        'overseer_board_detail',
        'overseer_board_list',
        'overseer_case',
        'overseer_dispatch',
        'overseer_open_board',
        'overseer_open_scene',
        'overseer_query',
        'overseer_stop',
        'overseer_submit_wait',
        'overseer_wait',
      ]);
      sub.diagnostic(`stage=verify-mcp status=ok version=${l3.version} tools=${l3.tools.join(',')}`);
    } catch (err) {
      sub.diagnostic(formatSafeFailureDiag('verify-mcp', err));
      throw new assert.AssertionError({
        message: err instanceof LiveStageError
          ? `L3 已安装入口冷启探针失败（${err.code}）：${err.message}`
          : 'L3 已安装入口冷启探针失败（INTERNAL）。',
      });
    }
  });

  // L4 绝不计为已通过的测试项，始终以 diagnostic 单列提醒 Coordinator 人工核实宿主当前会话工具契约
  t.diagnostic(
    'L4 hostContract=unverified: AGY 当前会话工具契约待核实（独立烟测不调用 LS，也不替代当前会话实时工具定义证据）。',
  );
});
