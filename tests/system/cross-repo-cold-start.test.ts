// tests/system/cross-repo-cold-start.test.ts — Wave 3.2 仓外冷启动系统测试：
// 在完全不含 AGENTS.md、docs/specs/、node_modules 的仓外环境中运行真实 13 文件静态打包产物，
// 结合空账本与真实同名冲突业务文件，系统验证跨仓路径、坐标复挂、混排图片与 Wave 1 轮内直连闭环。

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES } from '@ovsr/protocol';
import { foldPathKey, readRuntimeState, realpathSafe } from '@ovsr/platform';
import { RELEASE_BUNDLE_FILES } from '../../scripts/bundle-manifest.ts';
import { createIsolatedOfflineEnv } from '../support/test-env.ts';
import { runTeardown, stopDetachedSidecarByDataDir } from '../support/test-process.ts';
import {
  COLD_START_BUILD_SCRIPT,
  COLD_START_REPO_ROOT,
  TINY_PNG,
  assertSingleAcpCoordAndFile,
  clearDirFiles,
  collectFilesRecursive,
  createLoggingDriverShimBinDir,
  createMcpRpcClient,
  initExternalGitRepo,
  makeTempDir,
  readJsonLogs,
  toLocalFileUri,
  type AcpCapturedLog,
  type CodexCapturedLog,
  type McpRpcClient,
} from '../support/cold-start-harness.ts';

// 外层 RPC 超时统一大于内层 timeoutSec * 1000 + 默认 headroom（10s），避免内外超时撞车
const RPC_TIMEOUT_HEADROOM_MS = 15_000;
const rpcTimeoutFor = (timeoutSec: number): number => timeoutSec * 1_000 + RPC_TIMEOUT_HEADROOM_MS;

test(`Wave 3.2 仓外冷启动全链路：真实 ${RELEASE_BUNDLE_FILES.length} 文件静态包 + 零仓内文档 + 空账本 + 跨仓坐标/复挂 + 混排图片 + Wave 1 实证轮内直连`, async () => {
  const coldRoot = makeTempDir('ovsr-cold-start-');
  const buildOutDir = path.join(coldRoot, 'build-out');
  const pluginDataDir = path.join(coldRoot, 'plugin-data');
  const requestedTempDir = path.join(coldRoot, 'tmp');
  const workHub = path.join(coldRoot, 'workspace-hub');
  const repoAlpha = path.join(workHub, 'repo-alpha');
  const repoBeta = path.join(workHub, 'repo-beta');
  const nonGitSub = path.join(coldRoot, 'non-git-app', 'sub', 'module');
  fs.mkdirSync(workHub, { recursive: true });
  fs.mkdirSync(nonGitSub, { recursive: true });
  fs.writeFileSync(path.join(nonGitSub, 'index.ts'), 'export const nonGit = true;\n', 'utf8');

  initExternalGitRepo(repoAlpha, 'ALPHA', { withSubServices: true, withImage: true });
  initExternalGitRepo(repoBeta, 'BETA');

  // 确认外部业务空间完全零 AGENTS.md / 零 docs/specs / 零 node_modules
  for (const dir of [workHub, repoAlpha, repoBeta, nonGitSub]) {
    assert.equal(fs.existsSync(path.join(dir, 'AGENTS.md')), false);
    assert.equal(fs.existsSync(path.join(dir, 'docs', 'specs')), false);
    assert.equal(fs.existsSync(path.join(dir, 'node_modules')), false);
  }

  const shims = createLoggingDriverShimBinDir(coldRoot);
  let rpc: McpRpcClient | undefined;
  let headlessRpc: McpRpcClient | undefined;
  let sidecarPid: number | undefined;
  let nextRpcId = 1;

  try {
    // 产出完整 13 文件单层静态包，并从静态包根目录直接拉起 runtime/run-mcp.mjs
    execFileSync(
      process.execPath,
      [COLD_START_BUILD_SCRIPT, '--profile=next', `--out-dir=${buildOutDir}`],
      { cwd: COLD_START_REPO_ROOT, encoding: 'utf8' },
    );
    const bundleRoot = path.join(buildOutDir, 'dist', 'agy-overseer-next');
    const bundleFiles = collectFilesRecursive(bundleRoot);
    assert.equal(
      bundleFiles.length,
      RELEASE_BUNDLE_FILES.length,
      `静态包必须精确为 ${RELEASE_BUNDLE_FILES.length} 文件，实得：${bundleFiles.join(', ')}`,
    );
    assert.equal(fs.existsSync(path.join(bundleRoot, 'node_modules')), false);

    const runMcpPath = path.join(bundleRoot, 'runtime', 'run-mcp.mjs');
    const offlineEnv = createIsolatedOfflineEnv({
      rootDir: coldRoot,
      tempDir: requestedTempDir,
      extraBinDirs: [shims.binDir],
      overrides: {
        OVSR_COLD_ACP_SCENARIO_FILE: shims.acpScenarioFile,
        OVSR_COLD_CODEX_SCENARIO_FILE: shims.codexScenarioFile,
        OVSR_COLD_ACP_LOG_DIR: shims.acpLogDir,
        OVSR_COLD_CODEX_LOG_DIR: shims.codexLogDir,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'safe.directory',
        GIT_CONFIG_VALUE_0: '*',
      },
    });
    assert.equal(offlineEnv.tempDir, realpathSafe(requestedTempDir));

    const spawnMcp = (
      withRootsCapability: boolean,
      onCreated: (client: McpRpcClient) => void,
    ): McpRpcClient => {
      const child = spawn(
        process.execPath,
        [runMcpPath, '--profile=next', `--plugin-root=${bundleRoot}`, `--plugin-data=${pluginDataDir}`],
        { cwd: workHub, stdio: ['pipe', 'pipe', 'pipe'], env: offlineEnv.env },
      );
      const client = createMcpRpcClient(child);
      onCreated(client);
      client.send({
        jsonrpc: '2.0',
        id: nextRpcId++,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: withRootsCapability ? { roots: { listChanged: false } } : {},
        },
      });
      return client;
    };

    // ==================== 会话 1（有 roots 能力：多根、远程 URI、容器根 vs 业务仓、混排图片、Wave 1 闭环）====================
    const session1Rpc = spawnMcp(true, (client) => {
      rpc = client;
    });
    await session1Rpc.waitResponse(1);

      // 1A. 空账本 query(projects) 零历史误导
      fs.writeFileSync(shims.acpScenarioFile, JSON.stringify({ promptReplyText: 'init-ok' }), 'utf8');
      fs.writeFileSync(
        shims.codexScenarioFile,
        JSON.stringify({ startThreadId: 'thr-cold-1', turnStartId: 'turn-cold-1', finalText: 'codex-ok' }),
        'utf8',
      );
      const qEmpty = await session1Rpc.callTool(nextRpcId++, 'overseer_query', {
        view: 'projects',
        projection: 'compact',
        includeWorkers: true,
      });
      assert.equal(qEmpty.structuredContent.ok, true);
      const emptyProjData = qEmpty.structuredContent.data as {
        projects: unknown[];
        workers?: Array<{ id: string; available: boolean }>;
      };
      assert.deepEqual(emptyProjData.projects, [], '空账本首次查询 projects 必须为空，零历史误导');
      assert.ok((emptyProjData.workers?.length ?? 0) >= 4, '目录快照必须返回内置槽位');

      const rtState = readRuntimeState(path.join(pluginDataDir, 'sidecar-runtime.json'));
      assert.ok(rtState);
      sidecarPid = rtState.pid;

      // 1B. 多根宿主未传 projectPath -> 触发 WORKSPACE_AMBIGUOUS 明确指引
      session1Rpc.setRootsResponder(() => [
        { uri: toLocalFileUri(repoAlpha), name: 'repo-alpha' },
        { uri: toLocalFileUri(repoBeta), name: 'repo-beta' },
      ]);
      const ambRes = await session1Rpc.callTool(nextRpcId++, 'overseer_dispatch', {
        requestId: 'req-cold-ambiguous',
        adapter: 'agy-acp',
        purpose: 'consult',
        brief: 'multi root without projectPath',
      });
      assert.equal(ambRes.isError, true);
      assert.equal(ambRes.structuredContent.error?.['code'], ERROR_CODES.WORKSPACE_AMBIGUOUS);
      assert.ok(String(ambRes.structuredContent.error?.['message']).includes('projectPath'));

      // 1C. 远程 file://host/ URI 拒收（工具入参 -32602 & roots/list 报 WORKSPACE_REQUIRED）
      const remoteParamResp = await session1Rpc.callToolRaw(nextRpcId++, 'overseer_dispatch', {
        requestId: 'req-cold-remote-param',
        adapter: 'agy-acp',
        purpose: 'consult',
        brief: 'remote file uri param',
        projectPath: 'file://remote-host/share/repo-alpha',
      });
      assert.equal((remoteParamResp['error'] as { code?: number } | undefined)?.code, -32602);

      session1Rpc.setRootsResponder(() => [{ uri: 'file://remote-host/share/repo-alpha', name: 'remote' }]);
      const remoteRootRes = await session1Rpc.callTool(nextRpcId++, 'overseer_dispatch', {
        requestId: 'req-cold-remote-root',
        adapter: 'agy-acp',
        purpose: 'consult',
        brief: 'remote file uri root',
      });
      assert.equal(remoteRootRes.isError, true);
      assert.equal(remoteRootRes.structuredContent.error?.['code'], ERROR_CODES.WORKSPACE_REQUIRED);

      // 1D. 容器根 vs 具体业务仓显式 projectPath + 大小写/斜杠规范化 + 非 Git 子目录 cwd（逐请求关联日志与同名冲突文件身份）
      const billingSub = path.join(repoAlpha, 'services', 'billing');
      const mixedCaseSlashPath =
        process.platform === 'win32'
          ? billingSub.replaceAll('\\', '/').replace(/^[a-z]:/i, (m) => m.toLowerCase())
          : billingSub;

      for (const item of [
        { req: 'req-cold-hub', target: workHub, expectedCwd: workHub, expectedRel: '.' },
        {
          req: 'req-cold-alpha-billing',
          target: mixedCaseSlashPath,
          expectedCwd: billingSub,
          expectedRel: 'services/billing',
          fileCheck: { rel: 'src/handler.ts', marker: 'ALPHA:billing' },
        },
        {
          req: 'req-cold-beta',
          target: toLocalFileUri(repoBeta),
          expectedCwd: repoBeta,
          expectedRel: '.',
          fileCheck: { rel: 'src/config.ts', marker: 'BETA' },
        },
        {
          req: 'req-cold-nongit',
          target: nonGitSub,
          expectedCwd: nonGitSub,
          expectedRel: '.',
          useCwd: true,
          fileCheck: { rel: 'index.ts', marker: 'nonGit = true' },
        },
      ]) {
        clearDirFiles(shims.acpLogDir);
        const res = await session1Rpc.callTool(
          nextRpcId++,
          'overseer_submit_wait',
          {
            requestId: item.req,
            adapter: 'agy-acp',
            purpose: 'consult',
            brief: `cold check ${item.req}`,
            ...(item.useCwd ? { cwd: item.target } : { projectPath: item.target }),
            timeoutSec: 20,
          },
          rpcTimeoutFor(20),
        );
        assert.equal(res.structuredContent.ok, true, `${item.req} 失败：${JSON.stringify(res.structuredContent.error)}`);
        assertSingleAcpCoordAndFile({
          logDir: shims.acpLogDir,
          expectedCwd: item.expectedCwd,
          expectedRel: item.expectedRel,
          fileCheck: item.fileCheck,
          label: item.req,
        });
      }

      // 1D-bis. 跨盘异盘根证据下持久 Codex 拒绝同名误归属（desktop_project_unmatched 且保持真实执行 cwd）
      clearDirFiles(shims.codexLogDir);
      const otherDriveRoot = /^z:/i.test(repoAlpha) ? 'Y:\\Virtual\\repo-alpha' : 'Z:\\Virtual\\repo-alpha';
      fs.writeFileSync(
        shims.codexScenarioFile,
        JSON.stringify({
          startThreadId: 'thr-cold-xdrive-1',
          turnStartId: 'turn-cold-xdrive-1',
          projectsPages: [[{ id: 'proj-xdrive-1', name: 'repo-alpha', roots: [otherDriveRoot] }]],
          finalText: 'codex cross-drive unmatched ok',
        }),
        'utf8',
      );
      const xdriveRes = await session1Rpc.callTool(
        nextRpcId++,
        'overseer_submit_wait',
        {
          requestId: 'req-cold-codex-xdrive',
          adapter: 'codex-gpt',
          ephemeral: false,
          purpose: 'consult',
          brief: '跨盘同名项目拒绝误归属核验',
          projectPath: repoAlpha,
          timeoutSec: 20,
        },
        rpcTimeoutFor(20),
      );
      assert.equal(
        xdriveRes.structuredContent.ok,
        true,
        `跨盘 Codex 核验失败：${JSON.stringify(xdriveRes.structuredContent.error)}`,
      );
      const xdriveRunId = (xdriveRes.structuredContent.data as { receipt: { runId: string } }).receipt.runId;
      const xdriveDetail = (
        await session1Rpc.callTool(nextRpcId++, 'overseer_query', { view: 'detail', runId: xdriveRunId })
      ).structuredContent.data as { binding: Record<string, unknown>; result?: Record<string, unknown> };
      assert.equal(xdriveDetail.binding['desktopProjectId'], undefined, '异盘同名项目严禁误挂 desktopProjectId');
      assert.ok(
        Array.isArray(xdriveDetail.result?.['warnings']) &&
          (xdriveDetail.result['warnings'] as string[]).includes('desktop_project_unmatched'),
        '异盘未命中必须记录 desktop_project_unmatched 告警',
      );
      const xdriveCodexLog = readJsonLogs<CodexCapturedLog>(shims.codexLogDir).find((l) =>
        l.methods.includes('thread/start'),
      )!;
      assert.ok(xdriveCodexLog, '必须记录持久 Codex thread/start 日志');
      assert.equal(
        foldPathKey(realpathSafe(String(xdriveCodexLog.paramsByMethod['thread/start']?.[0]?.['cwd'] ?? ''))),
        foldPathKey(realpathSafe(repoAlpha)),
        '跨盘 unmatched 时 thread/start.cwd 仍必须保持真实 repoAlpha 路径',
      );

      // 1E. 混排 imagePaths 实测（agy-acp 支持收图 + codex-gpt 剥离并收 [未附图片附件说明]）
      clearDirFiles(shims.acpLogDir);
      clearDirFiles(shims.codexLogDir);
      fs.writeFileSync(
        shims.acpScenarioFile,
        JSON.stringify({
          promptReplyText: 'agy saw image\n```ovsr-action\n{"action":"complete"}\n```',
        }),
        'utf8',
      );
      fs.writeFileSync(
        shims.codexScenarioFile,
        JSON.stringify({
          startThreadId: 'thr-cold-img-1',
          turnStartId: 'turn-cold-img-1',
          finalText: 'codex noted omitted image\n```ovsr-action\n{"action":"complete"}\n```',
        }),
        'utf8',
      );

      const mixedImg = await session1Rpc.callTool(
        nextRpcId++,
        'overseer_submit_wait',
        {
          action: 'open',
          requestId: 'req-cold-mixed-images',
          brief: '检查页面布局截图差异',
          projectPath: repoAlpha,
          imagePaths: ['assets/ui-shot.png'],
          members: [
            { id: 'm_agy', role: 'advisor', adapter: 'agy-acp', profile: 'agy-expert' },
            { id: 'm_gpt', role: 'advisor', adapter: 'codex-gpt', profile: 'gpt-expert' },
          ],
          timeoutSec: 25,
        },
        rpcTimeoutFor(25),
      );
      assert.equal(
        mixedImg.structuredContent.ok,
        true,
        `混排带图 consult 失败：${JSON.stringify(mixedImg.structuredContent.error)}`,
      );
      const mixedCaseId = (mixedImg.structuredContent.data as { receipt: { caseId: string } }).receipt.caseId;
      const mixedDetail = (
        await session1Rpc.callTool(nextRpcId++, 'overseer_query', { view: 'case_detail', caseId: mixedCaseId, detail: 'full' })
      ).structuredContent.data as { runs: Array<{ runId: string; memberId: string; status: string }> };
      const gptRun = mixedDetail.runs.find((r) => r.memberId === 'm_gpt')!;
      assert.equal(gptRun.status, 'completed');
      const gptDetail = (
        await session1Rpc.callTool(nextRpcId++, 'overseer_query', { view: 'detail', runId: gptRun.runId })
      ).structuredContent.data as { binding: Record<string, unknown> };
      assert.deepEqual(gptDetail.binding['deliveredOmittedImagePaths'], ['assets/ui-shot.png']);

      const agyImgLogs = readJsonLogs<AcpCapturedLog>(shims.acpLogDir);
      assert.equal(agyImgLogs.length, 1);
      assert.equal(foldPathKey(realpathSafe(agyImgLogs[0]!.cwd)), foldPathKey(realpathSafe(repoAlpha)));
      const agyBlocks = agyImgLogs[0]!.paramsByMethod['session/prompt']?.[0]?.['prompt'] as Array<Record<string, unknown>>;
      assert.ok(String(agyBlocks[0]?.['text']).includes('实际工作目录='));
      assert.equal(agyBlocks[1]?.['type'], 'image');
      assert.equal(agyBlocks[1]?.['data'], TINY_PNG.toString('base64'));

      const codexImgLogs = readJsonLogs<CodexCapturedLog>(shims.codexLogDir);
      const codexTurnLog = codexImgLogs.find((l) => l.methods.includes('turn/start'))!;
      assert.ok(codexTurnLog, '必须找到执行 turn/start 的 codex-gpt 日志');
      assert.equal(foldPathKey(realpathSafe(codexTurnLog.cwd)), foldPathKey(realpathSafe(repoAlpha)));
      const codexTurnInput = (codexTurnLog.paramsByMethod['turn/start']?.[0]?.['input'] as Array<Record<string, unknown>>) ?? [];
      assert.equal(codexTurnInput.some((b) => b['type'] === 'image'), false, 'codex-gpt 严禁收到图片块');
      const codexPromptText = String(codexTurnInput[0]?.['text'] ?? '');
      assert.ok(codexPromptText.includes('[未附图片附件说明]'));
      assert.ok(codexPromptText.includes('assets/ui-shot.png'));
      assert.ok(codexPromptText.includes('实际工作目录='));

      // 1F. 在 repo-alpha/services/billing 创建隔离 worktree 供后续无根宿主复挂验证
      fs.writeFileSync(
        shims.acpScenarioFile,
        JSON.stringify({
          promptReplyText: 'billing worktree change',
          writeFiles: { 'src/handler.ts': "export const SERVICE = 'ALPHA:billing:v2';\n" },
        }),
        'utf8',
      );
      const wtCreated = await session1Rpc.callTool(
        nextRpcId++,
        'overseer_submit_wait',
        {
          requestId: 'req-cold-create-wt',
          adapter: 'agy-acp',
          purpose: 'implement',
          isolation: 'worktree',
          brief: '在 billing 子目录创建 worktree',
          projectPath: billingSub,
          timeoutSec: 20,
        },
        rpcTimeoutFor(20),
      );
      assert.equal(wtCreated.structuredContent.ok, true);
      const wtRunId = (wtCreated.structuredContent.data as { receipt: { runId: string } }).receipt.runId;
      const wtRunDetail = (
        await session1Rpc.callTool(nextRpcId++, 'overseer_query', { view: 'detail', runId: wtRunId })
      ).structuredContent.data as {
        workspace: { id: string; checkoutRoot: string; lifecycle: Record<string, unknown> };
      };
      const wtId = wtRunDetail.workspace.id;
      const wtRoot = realpathSafe(wtRunDetail.workspace.checkoutRoot);
      assert.equal(wtRunDetail.workspace.lifecycle['cwdRel'], 'services/billing');

      // 1G. Wave 1 实证端到端闭环：salon(blind_parallel) 含 advisor -> salon_blind -> salon_turn#1(session/resume + 实证形态① allow_once + 真实调用 adv)
      clearDirFiles(shims.acpLogDir);
      fs.writeFileSync(
        shims.acpScenarioFile,
        JSON.stringify({
          promptMode: 'inline_peer_ask',
          peerAskTarget: 'adv',
          peerAskQuestion: '请核实 repo-beta 的边界条件',
          childReplyText: 'ADVISOR_LIVE_REPLY_77',
        }),
        'utf8',
      );
      const salonRes = await session1Rpc.callTool(
        nextRpcId++,
        'overseer_submit_wait',
        {
          action: 'open',
          requestId: 'req-cold-salon-wave1',
          policy: 'round_robin',
          blind: true,
          peerMode: 'inline',
          maxRounds: 2,
          maxRuns: 6,
          brief: '跨仓圆桌盲写后公开轮直连顾问验证',
          projectPath: repoBeta,
          members: [
            { id: 'p1', role: 'peer', adapter: 'agy-acp', profile: 'agy-expert', canAsk: ['adv'], inlinePeer: true },
            { id: 'p2', role: 'peer', adapter: 'agy-acp', profile: 'agy-expert', canAsk: false },
            { id: 'adv', role: 'advisor', adapter: 'agy-acp', profile: 'agy-expert' },
          ],
          timeoutSec: 30,
        },
        rpcTimeoutFor(30),
      );
      assert.equal(
        salonRes.structuredContent.ok,
        true,
        `salon 端到端闭环失败：${JSON.stringify(salonRes.structuredContent.error)}`,
      );
      const salonCaseId = (salonRes.structuredContent.data as { receipt: { caseId: string } }).receipt.caseId;
      const salonDetail = (
        await session1Rpc.callTool(nextRpcId++, 'overseer_query', { view: 'case_detail', caseId: salonCaseId, detail: 'full' })
      ).structuredContent.data as {
        runs: Array<{ runId: string; memberId: string; status: string; binding?: Record<string, unknown> }>;
      };

      const p1Runs = salonDetail.runs.filter((r) => r.memberId === 'p1');
      const advRuns = salonDetail.runs.filter((r) => r.memberId === 'adv');
      assert.ok(p1Runs.length >= 2, `p1 必须包含 salon_blind 与 salon_turn#1，实得 ${p1Runs.length} 条`);
      assert.ok(advRuns.length >= 1, 'advisor 必须经真实 ovsr-peer/ask_peer 被拉起执行');
      assert.equal(advRuns[0]!.status, 'completed');

      const p1BlindDetail = (
        await session1Rpc.callTool(nextRpcId++, 'overseer_query', { view: 'detail', runId: p1Runs[0]!.runId })
      ).structuredContent.data as { binding: Record<string, unknown> };
      const p1Turn1Detail = (
        await session1Rpc.callTool(nextRpcId++, 'overseer_query', { view: 'detail', runId: p1Runs[1]!.runId })
      ).structuredContent.data as { binding: Record<string, unknown> };
      assert.notEqual(p1BlindDetail.binding['deliveredPeerGuide'], true, '盲写轮严禁落账 deliveredPeerGuide');
      assert.equal(p1Turn1Detail.binding['deliveredPeerGuide'], true, '首次公开轮必须补注并落账 deliveredPeerGuide');

      const p1Turn1Artifact = (
        await session1Rpc.callTool(nextRpcId++, 'overseer_query', { view: 'artifact', runId: p1Runs[1]!.runId })
      ).structuredContent.data as { content: string | null };
      assert.ok(
        p1Turn1Artifact.content?.includes('INLINE_PEER_OK::ADVISOR_LIVE_REPLY_77'),
        `p1 公开轮报告必须包含实证形态①放行后经真实 ovsr-peer 返回的顾问答复，实得：${String(p1Turn1Artifact.content)}`,
      );

      const salonLogs = readJsonLogs<AcpCapturedLog>(shims.acpLogDir);
      const resumedLog = salonLogs.find(
        (l) => l.methods.includes('session/resume') && l.serverRequestResponses.length > 0,
      );
      assert.ok(resumedLog, 'p1 首次公开轮必须走 session/resume 并收到 session/request_permission 响应');
      const resumePromptText = String(
        ((resumedLog.paramsByMethod['session/prompt']?.[0]?.['prompt'] as Array<Record<string, unknown>>)?.[0]?.['text']) ?? '',
      );
      assert.ok(resumePromptText.includes('ovsr-peer/ask_peer'), '首公开 delta 必须补注轮内 ask_peer 指引');
      assert.ok(resumePromptText.includes('adv'), '首公开 delta 必须补注顾问白名单 adv');
      const allowOutcome = (
        resumedLog.serverRequestResponses[0]?.['result'] as { outcome?: Record<string, unknown> } | undefined
      )?.outcome;
      assert.equal(allowOutcome?.['outcome'], 'selected');
      assert.equal(allowOutcome?.['optionId'], 'opt-allow-1', '实证形态① call_mcp_tool + kind:execute 必须获 allow_once');

      // ==================== 会话 2（无根宿主：config.workspace.reuse + 复挂三态坐标逐请求断言防同名文件误读）====================
      fs.writeFileSync(shims.acpScenarioFile, JSON.stringify({ promptReplyText: 'reuse-ok' }), 'utf8');
      const session2Rpc = spawnMcp(false, (client) => {
        headlessRpc = client;
      });
      await session2Rpc.waitResponse(nextRpcId - 1);

      // 2A. 无根宿主省略路径 + workspace.reuse -> 自动回落 worktree 内 services/billing
      clearDirFiles(shims.acpLogDir);
      const rOmit = await session2Rpc.callTool(
        nextRpcId++,
        'overseer_submit_wait',
        {
          requestId: 'req-cold-headless-reuse-omit',
          adapter: 'agy-acp',
          purpose: 'review',
          brief: 'headless reuse omit path',
          workspace: { mode: 'reuse', workspaceId: wtId },
          timeoutSec: 20,
        },
        rpcTimeoutFor(20),
      );
      assert.equal(rOmit.structuredContent.ok, true);
      assertSingleAcpCoordAndFile({
        logDir: shims.acpLogDir,
        expectedCwd: path.join(wtRoot, 'services', 'billing'),
        expectedRel: 'services/billing',
        fileCheck: { rel: 'src/handler.ts', marker: 'ALPHA:billing:v2' },
        label: 'reuse-omit',
      });

      // 2B. 显式传入仓根 -> cwdRel='.' 落 worktree 根
      clearDirFiles(shims.acpLogDir);
      const rRoot = await session2Rpc.callTool(
        nextRpcId++,
        'overseer_submit_wait',
        {
          requestId: 'req-cold-headless-reuse-root',
          adapter: 'agy-acp',
          purpose: 'review',
          brief: 'headless reuse repo root',
          projectPath: repoAlpha,
          workspace: { mode: 'reuse', workspaceId: wtId },
          timeoutSec: 20,
        },
        rpcTimeoutFor(20),
      );
      assert.equal(rRoot.structuredContent.ok, true);
      assertSingleAcpCoordAndFile({
        logDir: shims.acpLogDir,
        expectedCwd: wtRoot,
        expectedRel: '.',
        fileCheck: { rel: 'services/billing/src/handler.ts', marker: 'ALPHA:billing:v2' },
        label: 'reuse-root',
      });

      // 2C. 显式传入 services/orders 子目录 -> cwdRel='services/orders' 落 worktree 内 orders 子目录（不误读 billing 同名 handler.ts）
      clearDirFiles(shims.acpLogDir);
      const ordersSub = path.join(repoAlpha, 'services', 'orders');
      const rOrders = await session2Rpc.callTool(
        nextRpcId++,
        'overseer_submit_wait',
        {
          requestId: 'req-cold-headless-reuse-orders',
          adapter: 'agy-acp',
          purpose: 'review',
          brief: 'headless reuse orders subdir',
          projectPath: ordersSub,
          workspace: { mode: 'reuse', workspaceId: wtId },
          timeoutSec: 20,
        },
        rpcTimeoutFor(20),
      );
      assert.equal(rOrders.structuredContent.ok, true);
      assertSingleAcpCoordAndFile({
        logDir: shims.acpLogDir,
        expectedCwd: path.join(wtRoot, 'services', 'orders'),
        expectedRel: 'services/orders',
        fileCheck: { rel: 'src/handler.ts', marker: 'ALPHA:orders' },
        label: 'reuse-orders',
      });
  } finally {
    const rpcClientsToClose: McpRpcClient[] = [];
    if (headlessRpc) rpcClientsToClose.push(headlessRpc);
    if (rpc) rpcClientsToClose.push(rpc);
    const lazyStartAttempted = rpcClientsToClose.some((c) => c.hasSentToolCall());

    // 先并发关闭全部 MCP 客户端，避免仍在运行的 run-mcp.mjs 在 detached Sidecar 探测窗之外晚到拉起；
    // 单项关闭失败绝不阻断其余客户端关闭与 detached Sidecar 停稳，并纳入 Phase 1 阻止 Phase 2 删目录。
    const closeResults = await Promise.allSettled(rpcClientsToClose.map((c) => c.close()));
    const closeFailures = closeResults
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map((r) => () => Promise.reject(r.reason));

    await runTeardown({
      stopProcesses: [
        ...closeFailures,
        () =>
          stopDetachedSidecarByDataDir(pluginDataDir, {
            knownPid: sidecarPid,
            lazyStartAttempted,
          }),
      ],
      removeDirs: [coldRoot],
    });
  }
});
