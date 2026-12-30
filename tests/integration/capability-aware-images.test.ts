// tests/integration/capability-aware-images.test.ts — Wave 2.1 能力感知 imagePaths 投递全矩阵回归（契约 C + P2-2）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  STATIC_DRIVER_CAPABILITIES,
  normalizeValidatedImagePaths,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
  type StopEvidence,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { createSignalsStore, foldPathKey, normalizeWinPath, realpathSafe } from '@ovsr/platform';
import {
  AcpSessionError,
  DriverRegistry,
  OMITTED_IMAGES_SECTION_HEADER,
  buildDeliveredMetaBindingPatch,
  createAgyAcpDriver,
  validateAndLoadAgyImages,
  type DriverAdapter,
} from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import {
  CaseEngine,
  SidecarService,
  WorkersConfigLoader,
  collectResumeDeltaChain,
  normalizeDeliveredImageDedupKey,
  prepareV6WorkerPromptContext,
  resolveDeliveredImageIdentity,
  resolvePendingV6WorkerImagePaths,
} from '@ovsr/sidecar';
import { InvalidParamsError, validateDispatchInput } from '@ovsr/mcp';
import { assertOptionalStringArray } from '../../packages/mcp/src/validation-primitives.ts';
import { createSwitchableDirLink, makeRealTempDir, rmTempDirSafe } from '../support/test-fs.ts';
import { waitUntil } from '../support/test-wait.ts';

const FAKE_ACP_WORKER = path.resolve(process.cwd(), 'tests/support/fake-acp-worker.ts');

const CLEAN_STOP: StopEvidence = {
  protocolStop: true,
  forced: false,
  killExit: null,
  exitSeen: true,
  closeSeen: true,
  residualRisk: null,
};

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

// 非 git 用例专用轻量桩，避免重复拉起 git.exe 拖慢 Windows 并发回归
async function stubNonGitProbeWorkspace(cwd: string): Promise<WorkspaceProbeResult> {
  const normCwd = normalizeWinPath(realpathSafe(cwd));
  const dirKey = `dir:${foldPathKey(normCwd, process.platform)}`;
  return {
    cwd: normCwd,
    checkoutRoot: normCwd,
    checkoutKey: dirKey,
    repoKey: dirKey,
    cwdRel: '.',
    gitState: 'non_git',
  };
}

function makeScriptedAdapter(params: {
  readonly id: 'agy-acp' | 'codex-gpt' | 'hermes-acp';
  readonly supportsImages?: () => boolean;
  readonly onStart: (ctx: DriverStartContextPort) => Promise<DriverRunOutcomePort>;
}): DriverAdapter {
  const baseCaps = STATIC_DRIVER_CAPABILITIES[params.id];
  return {
    id: params.id,
    label: `Scripted ${params.id}`,
    transport: params.id === 'codex-gpt' ? 'stdio' : 'acp',
    implemented: true,
    capabilities: baseCaps,
    async probe() {
      const supportsImages = params.supportsImages ? params.supportsImages() : baseCaps.supportsImages;
      return {
        id: params.id,
        available: true,
        reason: null,
        warnings: [],
        capabilities: { ...baseCaps, supportsImages },
      };
    },
    async start(ctx): Promise<DriverRunHandlePort> {
      const outcomePromise = params.onStart(ctx);
      return {
        runId: ctx.runId,
        capabilities: baseCaps,
        endTurnReceived: true,
        async stop() {
          return CLEAN_STOP;
        },
        wait: () => outcomePromise,
      };
    },
  };
}

test('Wave 2.1 输入控制字符守卫（P2-2）：trim 前拒收控制字符与纯空白，允许合法含空格本地路径', () => {
  for (const bad of ['\n/tmp/a.png', '/tmp/a.png\r', '\t/tmp/a.png', '/tmp/a\x00.png', '   ']) {
    assert.throws(
      () => assertOptionalStringArray([bad], 'imagePaths'),
      (err: unknown) => err instanceof InvalidParamsError && err.code === -32602,
      `MCP 必须拒收非法元素：${JSON.stringify(bad)}`,
    );
    assert.throws(
      () => normalizeValidatedImagePaths([bad]),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `Protocol 必须拒收非法元素：${JSON.stringify(bad)}`,
    );
  }

  const spacePath = 'C:\\My Folder\\screen shot 1.png';
  assert.deepEqual(assertOptionalStringArray([spacePath], 'imagePaths'), [spacePath]);
  assert.deepEqual(normalizeValidatedImagePaths([spacePath]), [spacePath]);
  const validated = validateDispatchInput({
    brief: 'check spaced image path',
    imagePaths: [spacePath],
    projectPath: 'C:\\My Folder\\repo',
  });
  assert.deepEqual(validated['imagePaths'], [spacePath]);
});

test('Wave 2.1 准入矩阵：单发拒收、全员不支持拒收、仅 standby advisor 支持拒收、全顾问 salon 放行', async () => {
  const dir = makeRealTempDir('ovsr-w21-admit-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const imgPath = path.join(repoDir, 'my screen shot.png');
  fs.writeFileSync(imgPath, VALID_PNG);

  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(
      makeScriptedAdapter({
        id: 'agy-acp',
        onStart: async () => ({ status: 'completed', reportText: 'agy ok', stopEvidence: CLEAN_STOP }),
      }),
    )
    .registerAdapter(
      makeScriptedAdapter({
        id: 'codex-gpt',
        onStart: async () => ({ status: 'completed', reportText: 'gpt ok', stopEvidence: CLEAN_STOP }),
      }),
    )
    .registerAdapter(
      makeScriptedAdapter({
        id: 'hermes-acp',
        onStart: async () => ({ status: 'completed', reportText: 'hermes ok', stopEvidence: CLEAN_STOP }),
      }),
    );

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const engine = new CaseEngine({
    instanceId: 'sc-w21-admit',
    store,
    drivers: registry,
    signals: createSignalsStore(path.join(dir, 'sig')),
    runsDir: path.join(dir, 'runs'),
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    workersLoader: new WorkersConfigLoader(),
    probeWorkspaceFn: stubNonGitProbeWorkspace,
  });

  try {
    // 1. 单发不支持图片 -> Fail-Closed UNSUPPORTED + alternatives
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-w21-single-deny',
            brief: 'single with image',
            profile: 'gpt-expert',
            projectPath: repoDir,
            imagePaths: [imgPath],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.UNSUPPORTED &&
        Array.isArray(err.details?.['alternatives']) &&
        (err.details!['alternatives'] as string[]).includes('agy-expert'),
    );

    // 2. 多成员全不支持 -> Fail-Closed UNSUPPORTED + missingParticipants + alternatives
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'open',
            requestId: 'req-w21-all-deny',
            brief: 'all unsupported',
            projectPath: repoDir,
            imagePaths: [imgPath],
            members: [
              { id: 'c1', role: 'advisor', profile: 'gpt-expert' },
              { id: 'c2', role: 'advisor', adapter: 'hermes-acp' },
            ],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.UNSUPPORTED &&
        Array.isArray(err.details?.['missingParticipants']) &&
        (err.details!['missingParticipants'] as string[]).length === 2 &&
        Array.isArray(err.details?.['alternatives']) &&
        (err.details!['alternatives'] as string[]).includes('agy-expert'),
    );

    // 3. 常规 salon 中仅 standby advisor 支持图片、所有主流程参与席均不支持 -> 必须 Fail-Closed 拒收
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'open',
            requestId: 'req-w21-standby-only',
            policy: 'round_robin',
            brief: 'standby advisor cannot satisfy participants',
            projectPath: repoDir,
            imagePaths: [imgPath],
            members: [
              { id: 'p1', role: 'peer', profile: 'gpt-expert' },
              { id: 'p2', role: 'peer', adapter: 'hermes-acp' },
              { id: 'adv', role: 'advisor', profile: 'agy-expert' },
            ],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.UNSUPPORTED &&
        JSON.stringify(err.details?.['missingParticipants']) === JSON.stringify(['p1', 'p2']),
    );

    // 4. 全顾问 salon（全员 role='advisor'）全部进入 plan.participants，有 1 席支持图片即可放行
    const fullAdvisorSalon = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-w21-full-advisor-salon',
        policy: 'round_robin',
        blind: true,
        maxRuns: 2,
        brief: 'full advisor salon mixed images',
        projectPath: repoDir,
        imagePaths: [imgPath],
        members: [
          { id: 'a1', role: 'advisor', profile: 'agy-expert' },
          { id: 'a2', role: 'advisor', profile: 'gpt-expert' },
        ],
      },
    })) as { accepted: boolean; caseId: string };
    assert.equal(fullAdvisorSalon.accepted, true);
    await waitUntil(() => store.queryCaseStatus(fullAdvisorSalon.caseId)?.state !== 'running', {
      timeoutMs: 15_000,
      label: '等待全顾问 salon 结束 running',
    });
  } finally {
    await engine.disposeAll();
    store.close();
    await rmTempDirSafe(dir);
  }
});

test('Wave 2.1 混排投递、isDelta 去重、ask_reply 瘦身、onStarted 防早写与 resume 能力重算', async () => {
  const dir = makeRealTempDir('ovsr-w21-flow-');
  const repoDir = path.join(dir, 'repo');
  const worktreesDir = path.join(dir, 'wt');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  const imgPath = path.join(repoDir, 'ui screenshot.png');
  fs.writeFileSync(imgPath, VALID_PNG);

  let agySupportsImages = true;
  let agyCalls = 0;
  let gptCalls = 0;
  const seenContexts: Array<{
    readonly runId: string;
    readonly memberId: string;
    readonly adapter: string;
    readonly images?: readonly unknown[];
    readonly imagePaths?: DriverStartContextPort['imagePaths'];
    readonly entryPaths?: readonly string[];
    readonly rawPrompt?: string;
    readonly pendingDeliveryMeta?: DriverStartContextPort['pendingDeliveryMeta'];
  }> = [];

  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(
      makeScriptedAdapter({
        id: 'agy-acp',
        supportsImages: () => agySupportsImages,
        onStart: async (ctx) => {
          agyCalls += 1;
          seenContexts.push({
            runId: ctx.runId,
            memberId: ctx.memberId,
            adapter: ctx.adapter,
            images: ctx.images,
            imagePaths: ctx.imagePaths,
            entryPaths: ctx.entryPaths,
            rawPrompt: ctx.rawPrompt,
            pendingDeliveryMeta: ctx.pendingDeliveryMeta,
          });
          const metaPatch = buildDeliveredMetaBindingPatch(ctx.pendingDeliveryMeta) ?? {};
          const binding = {
            ...(ctx.sessionMeta ?? {}),
            acpSessionId: `sess-agy-${ctx.memberId}`,
            sessionId: `sess-agy-${ctx.memberId}`,
            ...(ctx.sessionDir ? { geminiDir: ctx.sessionDir } : {}),
            ...metaPatch,
          };
          if (ctx.sessionDir) fs.mkdirSync(ctx.sessionDir, { recursive: true });
          await ctx.hooks?.onBeforeSend?.({ binding });
          await ctx.hooks?.onStarted?.({ binding });
          if (ctx.memberId === 'p1' && agyCalls === 1) {
            return {
              status: 'completed',
              reportText: '首轮盲写\n```ovsr-action\n{"action":"complete"}\n```',
              bindingPatch: binding,
              stopEvidence: CLEAN_STOP,
            };
          }
          if (ctx.memberId === 'p1' && agyCalls === 2) {
            // 公开轮发起回合末 ask_peer 向 p2 问询，验证 ask_reply 瘦身
            return {
              status: 'completed',
              reportText:
                '请核对细节\n```ovsr-action\n{"action":"ask_peer","to":"p2","question":"请复核文本"}\n```',
              bindingPatch: binding,
              stopEvidence: CLEAN_STOP,
            };
          }
          return {
            status: 'completed',
            reportText: '完成\n```ovsr-action\n{"action":"complete"}\n```',
            bindingPatch: binding,
            stopEvidence: CLEAN_STOP,
          };
        },
      }),
    )
    .registerAdapter(
      makeScriptedAdapter({
        id: 'codex-gpt',
        onStart: async (ctx) => {
          gptCalls += 1;
          seenContexts.push({
            runId: ctx.runId,
            memberId: ctx.memberId,
            adapter: ctx.adapter,
            images: ctx.images,
            imagePaths: ctx.imagePaths,
            entryPaths: ctx.entryPaths,
            rawPrompt: ctx.rawPrompt,
            pendingDeliveryMeta: ctx.pendingDeliveryMeta,
          });
          const metaPatch = buildDeliveredMetaBindingPatch(ctx.pendingDeliveryMeta) ?? {};
          const preBind = {
            ...(ctx.sessionMeta ?? {}),
            threadId: 'thr-p2-1',
            ephemeral: false,
            ...metaPatch,
          };
          const startedBind = { ...preBind, turnId: `turn-p2-${gptCalls}` };
          await ctx.hooks?.onBound?.(preBind);
          // 验证 onBound 严禁早写 deliveredOmittedImagePaths
          const beforeStartDetail = store.queryRunDetail(ctx.runId, 'internal_gather')!;
          assert.equal(beforeStartDetail.binding['deliveredOmittedImagePaths'], undefined);
          await ctx.hooks?.onBeforeSend?.({ binding: preBind });
          await ctx.hooks?.onStarted?.({ binding: startedBind });
          return {
            status: 'completed',
            reportText:
              ctx.rawPrompt?.includes('[同伴问询]')
                ? '答疑回复完成'
                : '公开或盲轮发言\n```ovsr-action\n{"action":"complete"}\n```',
            bindingPatch: startedBind,
            stopEvidence: CLEAN_STOP,
          };
        },
      }),
    );

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const engine = new CaseEngine({
    instanceId: 'sc-w21-flow',
    store,
    drivers: registry,
    signals: createSignalsStore(path.join(dir, 'sig')),
    runsDir: path.join(dir, 'runs'),
    worktreesDir,
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    workersLoader: new WorkersConfigLoader(),
    probeWorkspaceFn: stubNonGitProbeWorkspace,
  });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-w21-salon-flow',
        policy: 'round_robin',
        blind: true,
        peerMode: 'end_turn',
        maxRuns: 10,
        brief: 'mixed image salon',
        projectPath: repoDir,
        imagePaths: [imgPath],
        members: [
          { id: 'p1', role: 'peer', profile: 'agy-expert' },
          { id: 'p2', role: 'peer', profile: 'gpt-expert' },
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting', {
      timeoutMs: 15_000,
      label: '等待混排 salon 进入 waiting',
    });

    // 检查 p1 首轮收到图片附件；p2 首轮剥离图片、注入 [未附图片附件说明]、未混入 entryPaths 且落账 deliveredOmittedImagePaths
    const p1First = seenContexts.find((c) => c.memberId === 'p1')!;
    const p2First = seenContexts.find((c) => c.memberId === 'p2')!;
    assert.equal(p1First.images?.length, 1);
    assert.equal(p2First.images, undefined);
    assert.equal(p2First.imagePaths, undefined);
    assert.ok(p2First.rawPrompt?.includes(OMITTED_IMAGES_SECTION_HEADER));
    assert.ok(p2First.rawPrompt?.includes('ui screenshot.png'));
    assert.equal(p2First.rawPrompt?.includes('[必读契约与入口]'), false, '绝不把图片路径塞入 entryPaths');
    const p2FirstRun = store.queryRunDetail(p2First.runId, 'internal_gather')!;
    assert.deepEqual(p2FirstRun.binding['deliveredOmittedImagePaths'], [imgPath]);

    // 检查 p2 的 ask_reply 子回合：剥离图片且绝不注入 [未附图片附件说明]
    const p2AskReply = seenContexts.find(
      (c) => c.memberId === 'p2' && c.rawPrompt?.includes('[同伴问询]'),
    );
    assert.ok(p2AskReply, '应存在 p2 ask_reply 回合');
    assert.equal(p2AskReply.images, undefined);
    assert.equal(p2AskReply.imagePaths, undefined);
    assert.equal(p2AskReply.rawPrompt?.includes(OMITTED_IMAGES_SECTION_HEADER), false);

    // 检查 p2 的公开轮 delta 续聊：因 deliveredOmittedImagePaths 已在首轮记账，delta 去重不再重复注入说明
    const p2DeltaTurn = seenContexts.find(
      (c) =>
        c.memberId === 'p2' &&
        c.runId !== p2First.runId &&
        !c.rawPrompt?.includes('[同伴问询]') &&
        c.rawPrompt?.includes('[同一会话增量续聊]'),
    );
    assert.ok(p2DeltaTurn, '应存在 p2 的 delta 续聊回合');
    assert.equal(p2DeltaTurn.images, undefined);
    assert.equal(p2DeltaTurn.rawPrompt?.includes(OMITTED_IMAGES_SECTION_HEADER), false);

    // 模拟 step 时 p1 的实探 supportsImages 收窄为 false：严禁从 case.config 复活图片，改按不支持席剥离并注入说明
    agySupportsImages = false;
    const beforeResumeCount = seenContexts.length;
    const statusBeforeResume = store.queryCaseStatus(started.caseId)!;
    await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-w21-resume-narrowed',
        caseId: started.caseId,
        expectedRevision: statusBeforeResume.revision,
        next: 'continue',
        targetMembers: ['p1'],
        message: '请继续评估',
      },
    });
    await waitUntil(
      () =>
        seenContexts.length > beforeResumeCount &&
        store.queryCaseStatus(started.caseId)?.state === 'waiting',
      {
        timeoutMs: 15_000,
        label: '等待 resume 后 p1 运行并回到 waiting',
      },
    );
    const p1Resumed = seenContexts.slice(beforeResumeCount).find((c) => c.memberId === 'p1');
    assert.ok(p1Resumed, '应存在 p1 恢复后的运行上下文');
    assert.equal(p1Resumed.images, undefined, 'resume 实探收窄后严禁从 Case 配置复活图片');
    assert.equal(p1Resumed.imagePaths, undefined);
    assert.ok(p1Resumed.rawPrompt?.includes(OMITTED_IMAGES_SECTION_HEADER));
  } finally {
    await engine.disposeAll();
    store.close();
    await rmTempDirSafe(dir);
  }
});

test('Wave 2.1 支持席非法图片与 ACP 握手 image=false 仍保持 preStartBlocked 强校验（绝不豁免）', async () => {
  const dir = makeRealTempDir('ovsr-w21-agy-strict-');
  const repoDir = path.join(dir, 'repo');
  const baseTemp = path.join(dir, 'wt');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(baseTemp, { recursive: true });
  const badImg = path.join(repoDir, 'fake.png');
  fs.writeFileSync(badImg, Buffer.from('not-a-real-png'));
  const goodImg = path.join(repoDir, 'real.png');
  fs.writeFileSync(goodImg, VALID_PNG);

  const makeAgy = (scenario: Record<string, unknown>) =>
    createAgyAcpDriver({
      baseTempDir: baseTemp,
      stopBudgetMs: 2_500,
      resolveExe: () => process.execPath,
      buildSpawnSpec: ({ defaultArgs, env }) => ({
        command: process.execPath,
        args: [FAKE_ACP_WORKER, ...defaultArgs],
        env: { ...env, OVSR_FAKE_ACP_SCENARIO: JSON.stringify(scenario) },
      }),
    });

  try {
    // 1. 非法图片魔数 -> preStartBlocked + invalid_image
    const drvBad = makeAgy({ imageSupported: true, promptReplyText: 'never' });
    const outBad = await (
      await drvBad.start({
        runId: 'run-bad-img',
        instanceId: 'sc-1',
        caseId: 'case-1',
        segment: 1,
        memberId: 'm1',
        role: 'advisor',
        adapter: 'agy-acp',
        purpose: 'consult',
        access: 'read',
        brief: 'inspect',
        ephemeralTriState: 'unspecified',
        cwd: repoDir,
        cwdRel: '.',
        images: [{ path: badImg }],
      })
    ).wait();
    assert.equal(outBad.status, 'blocked');
    assert.equal(outBad.reason, 'invalid_image');
    assert.equal(outBad.preStartBlocked, true);

    // 2. 握手返回 promptCapabilities.image = false -> preStartBlocked + image_unsupported
    const drvNoCap = makeAgy({ imageSupported: false, promptReplyText: 'never' });
    const outNoCap = await (
      await drvNoCap.start({
        runId: 'run-no-cap-img',
        instanceId: 'sc-1',
        caseId: 'case-1',
        segment: 1,
        memberId: 'm1',
        role: 'advisor',
        adapter: 'agy-acp',
        purpose: 'consult',
        access: 'read',
        brief: 'inspect',
        ephemeralTriState: 'unspecified',
        cwd: repoDir,
        cwdRel: '.',
        images: [{ path: goodImg }],
      })
    ).wait();
    assert.equal(outNoCap.status, 'blocked');
    assert.equal(outNoCap.reason, 'image_unsupported');
    assert.equal(outNoCap.preStartBlocked, true);
  } finally {
    await rmTempDirSafe(dir);
  }
});

test('Wave 2 盲审回归（P1-1 / P1-5 / P2-2）：无 members 单发消费 config.imagePaths、启动前复探不可用阻断启动、全不支持零副作用与探活复用', async () => {
  const dir = makeRealTempDir('ovsr-w21-review-reg-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const imgPath = path.join(repoDir, 'shot.png');
  fs.writeFileSync(imgPath, VALID_PNG);

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  let agyAvailable = true;
  let agyStarts = 0;
  let gptProbes = 0;
  let gptStarts = 0;
  let capturedAgyImages: unknown;

  const agyDriver: DriverAdapter = {
    id: 'agy-acp',
    label: 'agy-acp-test',
    transport: 'acp',
    implemented: true,
    capabilities: { ...STATIC_DRIVER_CAPABILITIES['agy-acp'] },
    async probe() {
      return {
        adapter: 'agy-acp',
        available: agyAvailable,
        reason: agyAvailable ? undefined : 'probe_timeout',
        capabilities: { ...STATIC_DRIVER_CAPABILITIES['agy-acp'] },
      };
    },
    async start(ctx) {
      agyStarts += 1;
      capturedAgyImages = ctx.images;
      const runId = ctx.runId;
      return {
        runId,
        capabilities: this.capabilities,
        endTurnReceived: true,
        async stop() { return null; },
        async wait() {
          ctx.hooks?.onStarted?.({ binding: { acpSessionId: `s-${runId}` } });
          return { status: 'completed', reason: 'end_turn', reportText: 'ok', endTurnReceived: true };
        },
      };
    },
  };
  const gptDriver: DriverAdapter = {
    id: 'codex-gpt',
    label: 'codex-gpt-test',
    transport: 'stdio',
    implemented: true,
    capabilities: { ...STATIC_DRIVER_CAPABILITIES['codex-gpt'] },
    async probe() {
      gptProbes += 1;
      return { adapter: 'codex-gpt', available: true, capabilities: { ...STATIC_DRIVER_CAPABILITIES['codex-gpt'] } };
    },
    async start(ctx) {
      gptStarts += 1;
      return {
        runId: ctx.runId,
        capabilities: this.capabilities,
        endTurnReceived: true,
        async stop() { return null; },
        async wait() {
          ctx.hooks?.onStarted?.({ binding: { threadId: `t-${ctx.runId}` } });
          return { status: 'completed', reason: 'completed', reportText: 'gpt-ok', endTurnReceived: true };
        },
      };
    },
  };

  const drivers = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(agyDriver)
    .registerAdapter(gptDriver);
  const engine = new CaseEngine({
    instanceId: 'sc-w21-reg',
    store,
    drivers,
    signals: createSignalsStore(path.join(dir, 'sig')),
    runsDir: path.join(dir, 'runs'),
  });
  const service = new SidecarService({
    engine,
    store,
    drivers,
    probeWorkspaceFn: stubNonGitProbeWorkspace,
  });

  try {
    // 1. P1-1：单发 dispatch 带 imagePaths -> 不支持席拒收，支持席收到 images
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-p11-single-cfg-deny',
            profile: 'gpt-expert',
            brief: 'check config image',
            projectPath: repoDir,
            imagePaths: ['shot.png'],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED,
      '单发 imagePaths 对不支持驱动必须拒收',
    );
    assert.equal(gptStarts, 0);

    const okSingle = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-p11-single-cfg-ok',
        profile: 'agy-expert',
        brief: 'check config image ok',
        projectPath: repoDir,
        imagePaths: ['shot.png'],
      },
    })) as { runId: string };
    await waitUntil(() => store.queryRunStatus(okSingle.runId)?.status === 'completed', {
      timeoutMs: 15_000,
      label: '等待单发图片 Run 完成',
    });
    assert.ok(Array.isArray(capturedAgyImages) && capturedAgyImages.length === 1);

    // 2. P2-2：全不支持多席拒收不增 Case、零启动、且单次请求复用 probe 缓存
    const casesBefore = store.queryCaseListView({ limit: 50 }).cases.length;
    gptProbes = 0;
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'open',
            requestId: 'req-p22-all-unsup',
            brief: 'all gpt with img',
            projectPath: repoDir,
            imagePaths: ['shot.png'],
            members: [
              { id: 'g1', role: 'advisor', profile: 'gpt-expert' },
              { id: 'g2', role: 'advisor', profile: 'gpt-expert' },
            ],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED,
    );
    assert.equal(store.queryCaseListView({ limit: 50 }).cases.length, casesBefore, '全不支持拒收不得写入新 Case');
    assert.equal(gptStarts, 0, '全不支持拒收不得启动驱动');
    assert.equal(gptProbes, 1, '同请求双席共享 codex-gpt 时应复用单次探活缓存');

    // 3. P1-5：建案探活可用，启动前复探失败（available=false）-> pre_start_blocked 且零 adapter.start，绝不剥离图片放行
    agyStarts = 0;
    const mixed = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-p15-prestart-unavail',
        brief: 'mixed pre-start probe fail',
        projectPath: repoDir,
        imagePaths: ['shot.png'],
        members: [
          { id: 'vis', role: 'advisor', profile: 'agy-expert' },
          { id: 'txt', role: 'advisor', profile: 'gpt-expert' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    agyAvailable = false;
    await waitUntil(() => store.queryCaseStatus(mixed.caseId)?.state === 'waiting', {
      timeoutMs: 15_000,
      label: '等待混合建案启前复探不可用进入 waiting',
    });
    const visRun = store.queryRunStatus(mixed.runIds[0]!);
    assert.equal(visRun?.status, 'blocked', '启动前复探不可用必须落 blocked 而非剥离图片继续跑');
    assert.equal(visRun?.reason, 'probe_timeout');
    assert.equal(agyStarts, 0, '启动前复探不可用时严禁调用 adapter.start');
  } finally {
    await engine.disposeAll();
    store.close();
    await rmTempDirSafe(dir);
  }
});

test('Wave 1b-2 V6 Worker deliveredImagePaths 去重一致性：大小写/斜杠/相对 vs 绝对/8.3/Junction/\\\\?\\ 别名收敛且不误撞', async () => {
  // 1. 共享去重键纯契约：本机平台经 resolveReal 收敛 8.3/Junction/\\?\，跨平台合成路径严守零 realpath
  const isWin = process.platform === 'win32';
  const expectedWinKey = 'c:/shortnamelong/repo/shot.png';
  const expectedPosixKey = '/real/long/repo/shot.png';
  if (isWin) {
    const winAliases = new Map<string, string>([
      ['C:\\SHORTN~1\\repo', 'C:\\ShortNameLong\\repo'],
      ['C:\\SHORTN~1\\repo\\shot.png', 'C:\\ShortNameLong\\repo\\shot.png'],
      ['D:\\junc-repo', 'C:\\ShortNameLong\\repo'],
      ['D:\\junc-repo\\shot.png', 'C:\\ShortNameLong\\repo\\shot.png'],
      ['\\\\?\\C:\\ShortNameLong\\repo\\shot.png', 'C:\\ShortNameLong\\repo\\shot.png'],
      ['C:\\ShortNameLong\\repo', 'C:\\ShortNameLong\\repo'],
      ['C:\\ShortNameLong\\repo\\shot.png', 'C:\\ShortNameLong\\repo\\shot.png'],
    ]);
    const fakeWinReal = (p: string): string => {
      for (const [k, v] of winAliases.entries()) {
        if (p.toLowerCase() === k.toLowerCase()) return v;
      }
      return p;
    };
    const winOpts = {
      workspaceDir: 'C:\\ShortNameLong\\repo',
      platform: 'win32' as const,
      resolveReal: fakeWinReal,
    };
    for (const variant of [
      'shot.png',
      './sub/../shot.png',
      'sub\\..\\SHOT.PNG',
      'C:\\ShortNameLong\\repo\\shot.png',
      'c:/SHORTNAMELONG/REPO/SHOT.PNG',
      'C:\\SHORTN~1\\repo\\shot.png',
      'D:\\junc-repo\\shot.png',
      '\\\\?\\C:\\ShortNameLong\\repo\\shot.png',
    ]) {
      assert.equal(normalizeDeliveredImageDedupKey(variant, winOpts), expectedWinKey, `别名未收敛：${variant}`);
    }
    assert.notEqual(
      normalizeDeliveredImageDedupKey('C:\\OtherRepo\\shot.png', winOpts),
      expectedWinKey,
      '不同目录同名图片严禁误去重',
    );
  } else {
    const posixAliases = new Map<string, string>([
      ['/short-alias/repo', '/real/long/repo'],
      ['/short-alias/repo/shot.png', '/real/long/repo/shot.png'],
      ['/junc-repo', '/real/long/repo'],
      ['/junc-repo/shot.png', '/real/long/repo/shot.png'],
      ['/real/long/repo', '/real/long/repo'],
      ['/real/long/repo/shot.png', '/real/long/repo/shot.png'],
    ]);
    const fakePosixReal = (p: string): string => posixAliases.get(p) ?? p;
    const posixOpts = {
      workspaceDir: '/real/long/repo',
      platform: 'linux' as const,
      resolveReal: fakePosixReal,
    };
    for (const variant of [
      'shot.png',
      './sub/../shot.png',
      '/real/long/repo/shot.png',
      '/short-alias/repo/shot.png',
      '/junc-repo/shot.png',
    ]) {
      assert.equal(normalizeDeliveredImageDedupKey(variant, posixOpts), expectedPosixKey, `别名未收敛：${variant}`);
    }
    assert.notEqual(
      normalizeDeliveredImageDedupKey('/other/repo/shot.png', posixOpts),
      expectedPosixKey,
    );
  }

  // 跨平台合成路径绝不误调本机 realpath（对齐 workspace.ts:178-181）
  let crossPlatformRealCalls = 0;
  const spyCrossReal = (p: string): string => {
    crossPlatformRealCalls += 1;
    return p;
  };
  if (isWin) {
    assert.equal(
      normalizeDeliveredImageDedupKey('./sub/../shot.png', {
        workspaceDir: '/real/long/repo',
        platform: 'linux',
        resolveReal: spyCrossReal,
      }),
      expectedPosixKey,
    );
    assert.equal(
      normalizeDeliveredImageDedupKey('/real/long/repo/shot.png', {
        platform: 'linux',
        resolveReal: spyCrossReal,
      }),
      expectedPosixKey,
    );
  } else {
    assert.equal(
      normalizeDeliveredImageDedupKey('sub\\..\\SHOT.PNG', {
        workspaceDir: 'C:\\ShortNameLong\\repo',
        platform: 'win32',
        resolveReal: spyCrossReal,
      }),
      expectedWinKey,
    );
    assert.equal(
      normalizeDeliveredImageDedupKey('\\\\?\\C:\\ShortNameLong\\repo\\shot.png', {
        platform: 'win32',
        resolveReal: spyCrossReal,
      }),
      expectedWinKey,
    );
  }
  assert.equal(crossPlatformRealCalls, 0, '跨平台合成路径严禁调用本机 realpath');

  // 阻塞项 2 纯契约：设备路径 / UNC / NTFS ADS 返回 null（严禁在预滤中折叠吞掉）；合法扩展路径 \\?\C:\... 正常折叠去重
  for (const unsafe of [
    '\\\\.\\C:\\ShortNameLong\\repo\\shot.png',
    '\\\\?\\UNC\\server\\share\\shot.png',
    '\\\\server\\share\\shot.png',
    'C:\\ShortNameLong\\repo\\shot.png:ads',
    '\\\\?\\C:\\ShortNameLong\\repo\\shot.png:$DATA',
  ]) {
    assert.equal(
      normalizeDeliveredImageDedupKey(unsafe, {
        workspaceDir: 'C:\\ShortNameLong\\repo',
        platform: 'win32',
      }),
      null,
      `不安全路径不得折叠为去重键：${unsafe}`,
    );
  }
  assert.equal(
    normalizeDeliveredImageDedupKey('\\\\?\\C:\\ShortNameLong\\repo\\shot.png', {
      workspaceDir: 'C:\\ShortNameLong\\repo',
      platform: 'win32',
    }),
    expectedWinKey,
  );
  assert.equal(normalizeDeliveredImageDedupKey('./sub\\IMG.png', { platform: 'win32' }), 'rel:sub/img.png');
  assert.equal(normalizeDeliveredImageDedupKey('./sub/IMG.png', { platform: 'linux' }), 'rel:sub/IMG.png');
  assert.notEqual(
    normalizeDeliveredImageDedupKey('shot.png', { platform: 'win32' }),
    expectedWinKey,
    '缺失 workspaceDir 的相对键必须带 rel: 前缀，防与绝对键误撞',
  );

  // P2：原生 Windows 当前盘根相对路径（\shots\screen.png、/shots/screen.png）必须与 <当前盘>:\shots\screen.png 收敛且不与异盘误合
  if (isWin) {
    const curDriveRoot = path.parse(process.cwd()).root;
    const curDriveAbs = path.join(curDriveRoot, 'shots', 'screen.png');
    const altDrive = curDriveRoot.toUpperCase().startsWith('D:') ? 'E:' : 'D:';
    const altDriveAbs = `${altDrive}\\shots\\screen.png`;
    const curDriveKey = normalizeDeliveredImageDedupKey(curDriveAbs, { platform: 'win32' });
    assert.ok(curDriveKey);
    for (const driveRootRel of ['\\shots\\screen.png', '/shots/screen.png']) {
      const resolvedId = resolveDeliveredImageIdentity(driveRootRel, {
        workspaceDir: `${altDrive}\\other-ws`,
        platform: 'win32',
      });
      assert.ok(resolvedId);
      assert.equal(
        resolvedId.dedupKey,
        curDriveKey,
        `当前盘根相对路径必须按进程当前盘收敛：${driveRootRel}`,
      );
      assert.ok(resolvedId.physicalAbsPath);
      assert.equal(
        resolvedId.physicalAbsPath.toLowerCase(),
        curDriveAbs.toLowerCase(),
      );
    }
    assert.notEqual(
      normalizeDeliveredImageDedupKey(altDriveAbs, { platform: 'win32' }),
      curDriveKey,
      '异盘同名路径严禁与当前盘根路径误收敛',
    );
    assert.equal(normalizeDeliveredImageDedupKey('\\\\shots\\screen.png', { platform: 'win32' }), null);
    assert.equal(normalizeDeliveredImageDedupKey('\\shots:ads\\screen.png', { platform: 'win32' }), null);
  } else {
    let winDriveRootRealCalls = 0;
    const winDriveRootRelKey = normalizeDeliveredImageDedupKey('\\shots\\screen.png', {
      platform: 'win32',
      resolveReal: (p) => {
        winDriveRootRealCalls += 1;
        return p;
      },
    });
    assert.equal(winDriveRootRealCalls, 0, '跨平台合成 Windows 盘根路径严禁调用本机 realpath');
    assert.notEqual(winDriveRootRelKey, normalizeDeliveredImageDedupKey('C:\\shots\\screen.png', { platform: 'win32' }));
    assert.notEqual(winDriveRootRelKey, normalizeDeliveredImageDedupKey('D:\\shots\\screen.png', { platform: 'win32' }));
  }

  // 2. 端到端 V6 Worker 连续会话链（worker-context.ts + session-reuse-worker.ts + dispatch-context.ts）
  const dir = makeRealTempDir('ovsr-w1b2-img-dedup-');
  const realRepo = path.join(dir, 'real-repo');
  const otherRepo = path.join(dir, 'other-repo');
  const linkRepo = path.join(dir, 'repo-junction');
  const worktreesDir = path.join(dir, 'wt');
  fs.mkdirSync(path.join(realRepo, 'sub'), { recursive: true });
  fs.mkdirSync(otherRepo, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  const shotPath = path.join(realRepo, 'shot.png');
  const newShotPath = path.join(realRepo, 'new.png');
  const otherShotPath = path.join(otherRepo, 'shot.png');
  fs.writeFileSync(shotPath, VALID_PNG);
  fs.writeFileSync(newShotPath, VALID_PNG);
  fs.writeFileSync(otherShotPath, VALID_PNG);

  let dirLink: ReturnType<typeof createSwitchableDirLink> | null = null;
  let agySupportsImages = true;
  const startedCtxs: Array<{
    readonly runId: string;
    readonly images?: DriverStartContextPort['images'];
    readonly pendingDeliveryMeta?: DriverStartContextPort['pendingDeliveryMeta'];
  }> = [];
  const nextDeliveredImages: string[][] = [];
  const nextBeforeImageLoadHooks: Array<() => void> = [];
  const nextValidateRealImages: boolean[] = [];
  const loadedImagesByRun = new Map<string, ReturnType<typeof validateAndLoadAgyImages>>();

  const registry = new DriverRegistry({ enableProbeCache: false }).registerAdapter(
    makeScriptedAdapter({
      id: 'agy-acp',
      supportsImages: () => agySupportsImages,
      onStart: async (ctx) => {
        startedCtxs.push({
          runId: ctx.runId,
          images: ctx.images,
          pendingDeliveryMeta: ctx.pendingDeliveryMeta,
        });
        const beforeLoad = nextBeforeImageLoadHooks.shift();
        const shouldRealLoad = nextValidateRealImages.shift() === true;
        if (beforeLoad) beforeLoad();
        if (shouldRealLoad && ctx.images && ctx.images.length > 0) {
          assert.ok(ctx.cwd, '实读图片链路时必须提供 ctx.cwd');
          loadedImagesByRun.set(
            ctx.runId,
            validateAndLoadAgyImages(ctx.images, ctx.cwd, { image: true }),
          );
        }
        const overrideDelivered = nextDeliveredImages.shift();
        const meta = overrideDelivered
          ? {
              ...(ctx.pendingDeliveryMeta ?? {}),
              deliveredImagePaths: overrideDelivered,
              // 显式剥离 deliveredImageKeys 以真实演练历史无冻结键的 deliveredImagePaths 回退分支
              deliveredImageKeys: undefined,
            }
          : ctx.pendingDeliveryMeta;
        const metaPatch = buildDeliveredMetaBindingPatch(meta) ?? {};
        const binding = {
          ...(ctx.sessionMeta ?? {}),
          acpSessionId: `sess-${ctx.memberId}`,
          sessionId: `sess-${ctx.memberId}`,
          ...(ctx.sessionDir ? { geminiDir: ctx.sessionDir } : {}),
          ...metaPatch,
        };
        if (ctx.sessionDir) fs.mkdirSync(ctx.sessionDir, { recursive: true });
        await ctx.hooks?.onBeforeSend?.({ binding });
        await ctx.hooks?.onStarted?.({ binding });
        return {
          status: 'completed',
          reportText: 'ok',
          bindingPatch: binding,
          stopEvidence: CLEAN_STOP,
        };
      },
    }),
  );

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const engine = new CaseEngine({
    instanceId: 'sc-w1b2-img-dedup',
    store,
    drivers: registry,
    signals: createSignalsStore(path.join(dir, 'sig')),
    runsDir: path.join(dir, 'runs'),
    worktreesDir,
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    workersLoader: new WorkersConfigLoader(),
    probeWorkspaceFn: stubNonGitProbeWorkspace,
  });

  try {
    dirLink = createSwitchableDirLink(realRepo, linkRepo);

    // 首轮以相对路径 shot.png 投递（经 Junction 工作区）
    const created = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-w1b2-img-1',
        projectPath: linkRepo,
        profile: 'agy-expert',
        keep: true,
        brief: '首轮投递相对图片',
        imagePaths: ['shot.png'],
      },
    })) as { workerId: string; runId: string };
    await waitUntil(() => store.queryRunStatus(created.runId)?.status === 'completed', {
      timeoutMs: 15_000,
      label: '等待首轮 V6 Worker 完成',
    });

    const linkShotPath = path.join(linkRepo, 'shot.png');
    const extendedShotPath =
      process.platform === 'win32'
        ? shotPath.startsWith('\\\\?\\')
          ? shotPath
          : `\\\\?\\${shotPath}`
        : shotPath;
    const altSlashCaseShot =
      process.platform === 'win32'
        ? shotPath.replaceAll('\\', '/').toUpperCase()
        : shotPath;
    const aliasCandidates = [
      'shot.png',
      '.\\sub\\..\\shot.png',
      shotPath,
      linkShotPath,
      extendedShotPath,
      altSlashCaseShot,
      newShotPath,
      otherShotPath,
    ];

    // collectResumeDeltaChain + resolvePendingV6WorkerImagePaths 仅保留真正未投递的 new.png 与 other-repo/shot.png
    const pending = resolvePendingV6WorkerImagePaths({
      store,
      workerId: created.workerId,
      candidateImagePaths: aliasCandidates,
      contextMode: 'delta',
      resumedFromRunId: created.runId,
      workspaceDir: realRepo,
    });
    assert.deepEqual(pending, [newShotPath, otherShotPath]);

    // prepareV6WorkerPromptContext 装配出的 images 与 pendingDeliveryMeta 同样完成别名去重
    const workerDetail = store.queryCaseDetailAllPosts(created.workerId, { viewer: 'external' })!;
    const bundle = prepareV6WorkerPromptContext({
      store,
      caseDetail: workerDetail,
      runId: created.runId,
      memberId: 'm1',
      segment: 2,
      brief: '续问检查别名去重',
      imagePaths: aliasCandidates,
      workspaceAnchor: { cwd: linkRepo, cwdRel: '.' },
      contextMode: 'delta',
      resumedFromRunId: created.runId,
    });
    assert.deepEqual(bundle.imagePaths, undefined, 'config.imagePaths 仅含 shot.png 时全部别名均应被去重');
    assert.equal(bundle.images, undefined);

    // 2b. 反向测试：首轮记录绝对 Junction 路径，续问传相对 ./sub/../shot.png 同样去重，并令不支持图片的续问不被误拒
    const realRepo2 = path.join(dir, 'real-repo-2');
    const linkRepo2 = path.join(dir, 'repo-junction-2');
    fs.mkdirSync(path.join(realRepo2, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(realRepo2, 'shot.png'), VALID_PNG);
    const dirLink2 = createSwitchableDirLink(realRepo2, linkRepo2);
    const linkShotPath2 = path.join(linkRepo2, 'shot.png');
    try {
      nextDeliveredImages.push([linkShotPath2]);
      const worker2 = (await service.handleCall({
        op: 'dispatch',
        input: {
          requestId: 'req-w1b2-img-2',
          projectPath: realRepo2,
          profile: 'agy-expert',
          keep: true,
          brief: '首轮投递 Junction 绝对路径',
          imagePaths: ['sub/../shot.png'],
        },
      })) as { workerId: string; runId: string };
      await waitUntil(() => store.queryRunStatus(worker2.runId)?.status === 'completed', {
        timeoutMs: 15_000,
        label: '等待 worker2 首轮完成',
      });

      const chain2 = collectResumeDeltaChain({
        store,
        caseId: worker2.workerId,
        memberId: 'm1',
        resumedFromRunId: worker2.runId,
        allReplies: [],
        workerInstanceId: worker2.workerId,
        workspaceDir: realRepo2,
      });
      const relShot2Key = normalizeDeliveredImageDedupKey('./sub/../shot.png', { workspaceDir: realRepo2 });
      assert.ok(relShot2Key);
      assert.equal(chain2.deliveredImagePaths.has(relShot2Key), true);

      // dispatch-context.ts 在 config.imagePaths 已全量去重后（未显式传新 imagePaths，区别于 service-worker.ts:242-252 提前能力拒收），supportsImages=false 续问放行
      agySupportsImages = false;
      const cont2 = (await service.handleCall({
        op: 'dispatch',
        input: {
          requestId: 'req-w1b2-img-2-cont',
          workerId: worker2.workerId,
          brief: 'config.imagePaths 已全去重时续问不应因能力收窄被拒',
        },
      })) as { runId: string };
      await waitUntil(() => store.queryRunStatus(cont2.runId)?.status === 'completed', {
        timeoutMs: 15_000,
        label: '等待 worker2 续问完成',
      });
      const cont2Ctx = startedCtxs.find((c) => c.runId === cont2.runId)!;
      assert.equal(cont2Ctx.images, undefined);
    } finally {
      dirLink2.dispose();
    }

    // 2c. 非碰撞边界：首轮记录 other-repo/shot.png，续问候选相对 shot.png（位于 realRepo3）严禁误去重
    const realRepo3 = path.join(dir, 'real-repo-3');
    fs.mkdirSync(realRepo3, { recursive: true });
    fs.writeFileSync(path.join(realRepo3, 'shot.png'), VALID_PNG);
    nextDeliveredImages.push([otherShotPath]);
    agySupportsImages = true;
    const worker3 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-w1b2-img-3',
        projectPath: realRepo3,
        profile: 'agy-expert',
        keep: true,
        brief: '首轮记录异目录同名图片',
        imagePaths: ['shot.png'],
      },
    })) as { workerId: string; runId: string };
    await waitUntil(() => store.queryRunStatus(worker3.runId)?.status === 'completed', {
      timeoutMs: 15_000,
      label: '等待 worker3 首轮完成',
    });

    const stillPending = resolvePendingV6WorkerImagePaths({
      store,
      workerId: worker3.workerId,
      candidateImagePaths: ['shot.png'],
      contextMode: 'delta',
      resumedFromRunId: worker3.runId,
      workspaceDir: realRepo3,
    });
    assert.deepEqual(stillPending, ['shot.png']);

    // 2d. 阻塞项 2 前置过滤全链路：已投递 shot.png 时，设备路径 \\.\... 严禁被预滤吞掉，必须透传至加载器报 invalid_image(device_path)；合法 \\?\... 正常去重
    if (process.platform === 'win32') {
      const bareShot = shotPath.replace(/^\\\\\?\\/, '');
      const deviceShot = `\\\\.\\${bareShot}`;
      const extShot = `\\\\?\\${bareShot}`;
      const filtered = resolvePendingV6WorkerImagePaths({
        store,
        workerId: created.workerId,
        candidateImagePaths: [deviceShot, extShot],
        contextMode: 'delta',
        resumedFromRunId: created.runId,
        workspaceDir: realRepo,
      });
      assert.deepEqual(filtered, [deviceShot], '设备路径必须原样保留至加载器，相邻合法 \\\\?\\ 扩展路径必须去重');
      const baseWorkerDetail = store.queryCaseDetailAllPosts(created.workerId, { viewer: 'external' })!;
      const bundleDev = prepareV6WorkerPromptContext({
        store,
        caseDetail: {
          ...baseWorkerDetail,
          config: { ...baseWorkerDetail.config, imagePaths: [deviceShot, extShot] },
        },
        runId: created.runId,
        memberId: 'm1',
        segment: 2,
        brief: '续问设备路径拒收',
        workspaceAnchor: { cwd: realRepo, cwdRel: '.' },
        contextMode: 'delta',
        resumedFromRunId: created.runId,
      });
      assert.deepEqual(bundleDev.images, [{ path: deviceShot }], 'prepareV6WorkerPromptContext 必须保留设备路径并去重合法 \\\\?\\ 扩展路径');
      assert.throws(
        () => validateAndLoadAgyImages(bundleDev.images!, realRepo, { image: true }),
        (err: unknown) =>
          err instanceof AcpSessionError &&
          err.reason === 'invalid_image' &&
          err.cause instanceof ContractError &&
          err.cause.code === ERROR_CODES.INVALID_INPUT &&
          err.cause.reason === 'device_path',
        '预滤透传的设备路径必须在加载器抛 invalid_image(device_path)',
      );
    }

    // 2e. P1 + 阻塞项 3：图片目录 Junction 改指（实跑 validateAndLoadAgyImages 校验字节 payload）
    const PNG_A = Buffer.concat([VALID_PNG, Buffer.from('IMG_A_PAYLOAD')]);
    const PNG_B = Buffer.concat([VALID_PNG, Buffer.from('IMG_B_PAYLOAD')]);

    // 2e-1：握手/发送前改指（onStart 模拟 ACP 握手期间 J 从 A 改指 B 后才调用 validateAndLoadAgyImages）
    //       必须仍实际读取并发送 A（因 ImageAttachmentSpec.absPath 已在 t0 冻结），与 deliveredImageKeys(A) 恒一致
    const imgDirA = path.join(dir, 'img-dir-a');
    const imgDirB = path.join(dir, 'img-dir-b');
    const imgLinkDir = path.join(dir, 'img-dir-junction');
    const repoImgRetarget = path.join(dir, 'repo-img-retarget');
    fs.mkdirSync(imgDirA, { recursive: true });
    fs.mkdirSync(imgDirB, { recursive: true });
    fs.mkdirSync(repoImgRetarget, { recursive: true });
    const shotA = path.join(imgDirA, 'shot.png');
    const shotB = path.join(imgDirB, 'shot.png');
    const shotViaLink = path.join(imgLinkDir, 'shot.png');
    fs.writeFileSync(shotA, PNG_A);
    fs.writeFileSync(shotB, PNG_B);
    const imgDirLink = createSwitchableDirLink(imgDirA, imgLinkDir);
    try {
      nextBeforeImageLoadHooks.push(() => {
        imgDirLink.retarget(imgDirB);
      });
      nextValidateRealImages.push(true);
      const workerHandshakeRetarget = (await service.handleCall({
        op: 'dispatch',
        input: {
          requestId: 'req-w1b2-img-handshake-1',
          projectPath: repoImgRetarget,
          profile: 'agy-expert',
          keep: true,
          brief: '握手期 Junction 改指验证实读与记账一致',
          imagePaths: [shotViaLink],
        },
      })) as { workerId: string; runId: string };
      await waitUntil(() => store.queryRunStatus(workerHandshakeRetarget.runId)?.status === 'completed', {
        timeoutMs: 15_000,
        label: '等待握手期改指首轮完成',
      });
      const rHandshakeLoaded = loadedImagesByRun.get(workerHandshakeRetarget.runId);
      assert.ok(rHandshakeLoaded && rHandshakeLoaded.blocks.length === 1);
      assert.equal(
        rHandshakeLoaded.blocks[0]?.['data'],
        PNG_A.toString('base64'),
        '握手期改指后，validateAndLoadAgyImages 必须仍读取 t0 冻结的 A 图片而非 B',
      );
      assert.equal(
        rHandshakeLoaded.beforeImages[0]?.path.toLowerCase(),
        realpathSafe(shotA).toLowerCase(),
      );
      const rHandshakeDetail = store.queryRunDetail(workerHandshakeRetarget.runId, 'internal_gather')!;
      assert.deepEqual(
        rHandshakeDetail.binding['deliveredImageKeys'],
        [normalizeDeliveredImageDedupKey(shotA, { workspaceDir: repoImgRetarget })],
        'deliveredImageKeys 必须与实际读图发送的 A 物理身份恒一致',
      );
      assert.deepEqual(
        resolvePendingV6WorkerImagePaths({
          store,
          workerId: workerHandshakeRetarget.workerId,
          candidateImagePaths: [shotA, shotB, shotViaLink],
          contextMode: 'delta',
          resumedFromRunId: workerHandshakeRetarget.runId,
          workspaceDir: repoImgRetarget,
        }),
        [shotB],
        '握手期改指后，续问应去重已实际发送的 A，且同轮内指向同一物理文件 B 的别名 J 也须合并去重为 1 份',
      );
      assert.deepEqual(
        resolvePendingV6WorkerImagePaths({
          store,
          workerId: workerHandshakeRetarget.workerId,
          candidateImagePaths: [shotA, shotViaLink],
          contextMode: 'delta',
          resumedFromRunId: workerHandshakeRetarget.runId,
          workspaceDir: repoImgRetarget,
        }),
        [shotViaLink],
        '握手期改指后，仅传 A 与现指 B 的 J 时应去重 A、放行 J',
      );
    } finally {
      imgDirLink.dispose();
    }

    // 2e-2：相邻场景——发送 A 完成后才将 Junction 从 A 改指 B，续问去重 A 并实际读取发送 B；
    //       同轮内 B 与其 Junction 别名合并为 1 份，不同目录同名图片 C 独立保留，跨盘相对路径 C:shot.png 透传拒收
    const imgDirA2 = path.join(dir, 'img-dir-a2');
    const imgDirB2 = path.join(dir, 'img-dir-b2');
    const imgDirC2 = path.join(dir, 'img-dir-c2');
    const imgLinkDir2 = path.join(dir, 'img-dir-junction-2');
    const repoImgRetarget2 = path.join(dir, 'repo-img-retarget-2');
    fs.mkdirSync(imgDirA2, { recursive: true });
    fs.mkdirSync(imgDirB2, { recursive: true });
    fs.mkdirSync(imgDirC2, { recursive: true });
    fs.mkdirSync(repoImgRetarget2, { recursive: true });
    const shotA2 = path.join(imgDirA2, 'shot.png');
    const shotB2 = path.join(imgDirB2, 'shot.png');
    const shotC2 = path.join(imgDirC2, 'shot.png');
    const shotViaLink2 = path.join(imgLinkDir2, 'shot.png');
    fs.writeFileSync(shotA2, PNG_A);
    fs.writeFileSync(shotB2, PNG_B);
    fs.writeFileSync(shotC2, VALID_PNG);
    const imgDirLink2 = createSwitchableDirLink(imgDirA2, imgLinkDir2);
    try {
      nextValidateRealImages.push(true);
      const workerImgLink = (await service.handleCall({
        op: 'dispatch',
        input: {
          requestId: 'req-w1b2-img-retarget-1',
          projectPath: repoImgRetarget2,
          profile: 'agy-expert',
          keep: true,
          brief: '首轮经 Junction 实读投递 A 目录图片',
          imagePaths: [shotViaLink2],
        },
      })) as { workerId: string; runId: string };
      await waitUntil(() => store.queryRunStatus(workerImgLink.runId)?.status === 'completed', {
        timeoutMs: 15_000,
        label: '等待图片 Junction 首轮完成',
      });
      const r1Loaded = loadedImagesByRun.get(workerImgLink.runId);
      assert.ok(r1Loaded && r1Loaded.blocks.length === 1);
      assert.equal(r1Loaded.blocks[0]?.['data'], PNG_A.toString('base64'));
      const r1Detail = store.queryRunDetail(workerImgLink.runId, 'internal_gather')!;
      assert.deepEqual(
        r1Detail.binding['deliveredImageKeys'],
        [normalizeDeliveredImageDedupKey(shotA2, { workspaceDir: repoImgRetarget2 })],
        't0 必须冻结实际已投递物理图片键 A2',
      );

      // 发送完成后仅将图片目录 Junction 从 A2 改指 B2（工作区保持不变）
      imgDirLink2.retarget(imgDirB2);

      const afterRetarget = resolvePendingV6WorkerImagePaths({
        store,
        workerId: workerImgLink.workerId,
        candidateImagePaths: [shotA2, shotB2, shotViaLink2, shotC2],
        contextMode: 'delta',
        resumedFromRunId: workerImgLink.runId,
        workspaceDir: repoImgRetarget2,
      });
      assert.deepEqual(
        afterRetarget,
        [shotB2, shotC2],
        '发送完成后改指 B2：A2 去重，同轮 B2 与现指 B2 的 J2 合并为 1 份，不同目录同名图片 C2 独立保留',
      );
      const bundleSameTurnDup = prepareV6WorkerPromptContext({
        store,
        caseDetail: store.queryCaseDetailAllPosts(workerImgLink.workerId, { viewer: 'external' })!,
        runId: workerImgLink.runId,
        memberId: 'm1',
        segment: 2,
        brief: '同轮同时传入 B2 与 J2 及不同目录 C2',
        imagePaths: [shotA2, shotB2, shotViaLink2, shotC2],
        workspaceAnchor: { cwd: repoImgRetarget2, cwdRel: '.' },
        contextMode: 'delta',
        resumedFromRunId: workerImgLink.runId,
      });
      // 注意：config.imagePaths 仍持有 [shotViaLink2]，故此测试直接验证 resolvePendingV6WorkerImagePaths + 跨盘相对路径
      assert.deepEqual(bundleSameTurnDup.imagePaths, [shotViaLink2]);
      assert.equal(normalizeDeliveredImageDedupKey('C:shot.png', { workspaceDir: repoImgRetarget2 }), null);
      assert.deepEqual(
        resolvePendingV6WorkerImagePaths({
          store,
          workerId: workerImgLink.workerId,
          candidateImagePaths: [shotA2, 'C:shot.png'],
          contextMode: 'delta',
          resumedFromRunId: workerImgLink.runId,
          workspaceDir: repoImgRetarget2,
        }),
        ['C:shot.png'],
        '跨盘驱动器相对路径不得在去重预滤阶段被吞掉，须交由加载器报 invalid_image',
      );
      const loadedB2 = validateAndLoadAgyImages(bundleSameTurnDup.images!, repoImgRetarget2, { image: true });
      assert.equal(loadedB2.blocks[0]?.['data'], PNG_B.toString('base64'));
    } finally {
      imgDirLink2.dispose();
    }

    // 2f. 阻塞项 1 复用工作树子目录：共享 lifecycle.worktreeCwd=wt/A，本案显式复挂 wt/B（caseCwdRel='B'）
    //     首轮历史缺 deliveredImageKeys 的 legacy 回退必须按本案实际子目录 wt/B 去重，不得误按共享 wt/A 去重
    const wtRoot = path.join(dir, 'shared-wt');
    const wtSubA = path.join(wtRoot, 'A');
    const wtSubB = path.join(wtRoot, 'B');
    const wtShotA = path.join(wtSubA, 'shot.png');
    const wtShotB = path.join(wtSubB, 'shot.png');
    fs.mkdirSync(wtSubA, { recursive: true });
    fs.mkdirSync(wtSubB, { recursive: true });
    fs.writeFileSync(wtShotA, VALID_PNG);
    fs.writeFileSync(wtShotB, VALID_PNG);

    const wtRootNorm = normalizeWinPath(realpathSafe(wtRoot));
    const wtKey = `git:${foldPathKey(wtRootNorm, process.platform)}`;
    const wtWorkerId = 'wrk-w1b2-wt-subdir';
    const wtRunId = 'run-w1b2-wt-subdir-1';
    store.createWorkerDispatch({
      requestId: 'req-w1b2-wt-subdir-1',
      instanceId: engine.instanceId,
      workerId: wtWorkerId,
      runId: wtRunId,
      projectId: 'proj-w1b2-wt-subdir',
      projectRoot: wtRootNorm,
      title: '复用工作树子目录 B 回归',
      brief: '复用工作树子目录 B 首轮',
      profile: 'agy-expert',
      adapter: 'agy-acp',
      purpose: 'research',
      access: 'read',
      keep: true,
      frozenCwd: foldPathKey(normalizeWinPath(realpathSafe(wtSubB)), process.platform),
      workspaceKind: 'worktree',
      workspaceLifecycleExtra: {
        worktreeCwd: wtSubA,
        cwdRel: 'A',
        sourceCheckoutRoot: wtRootNorm,
      },
      workspace: {
        cwd: wtSubB,
        checkoutRoot: wtRootNorm,
        checkoutKey: wtKey,
        repoKey: wtKey,
        cwdRel: 'B',
        gitState: 'git',
      },
      imagePaths: ['shot.png'],
    });
    store.markBeforeSend({ runId: wtRunId, instanceId: engine.instanceId });
    store.markStarted({
      runId: wtRunId,
      instanceId: engine.instanceId,
      binding: {
        acpSessionId: 'sess-wt-subdir',
        // 故意不写 deliveredImageKeys，直接验证无冻结键历史工作树回退路径
        deliveredImagePaths: ['shot.png'],
      },
    });
    const wtPending = resolvePendingV6WorkerImagePaths({
      store,
      workerId: wtWorkerId,
      candidateImagePaths: ['shot.png', wtShotB, wtShotA],
      contextMode: 'delta',
      resumedFromRunId: wtRunId,
      workspaceDir: wtSubB,
    });
    assert.deepEqual(
      wtPending,
      [wtShotA],
      '复用工作树子目录 B 时，历史 shot.png 必须按 B 去重，保留未投递的 A 图片',
    );
  } finally {
    dirLink?.dispose();
    await engine.disposeAll();
    store.close();
    await rmTempDirSafe(dir);
  }
});
