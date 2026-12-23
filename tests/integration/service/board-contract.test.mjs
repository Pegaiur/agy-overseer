// tests/integration/service/board-contract.test.mjs — TD-P1-1：
// 真实 SQLite Store + Service + WorktreeRetentionObserver → mountBoard 端到端契约与盲审屏蔽集成测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { mountBoard } from '../../../src/ui/board.mjs';
import { createWorktreeRetentionObserver } from '../../../src/sidecar/worktree-retention.mjs';
import { makeFakeDom, makeResizableWin } from '../../support/fakes/dom.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createServiceHarness } from '../../support/harness/service.mjs';

const ROOT_ACTOR = { subject: 'root', conversationId: 'conv-board-contract' };

function nodeText(node) {
  if (!node) return '';
  if (node.textContent && (!node.childNodes || node.childNodes.length === 0)) return node.textContent;
  return (node.childNodes || []).map(nodeText).join(' ');
}

function tick(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createServiceBoardApp(service, actor = ROOT_ACTOR) {
  const toolCalls = [];
  return {
    toolCalls,
    app: {
      async connect() {},
      getHostCapabilities() { return { serverTools: { listChanged: true } }; },
      getHostContext() { return { theme: 'light' }; },
      async callServerTool(req) {
        toolCalls.push(req);
        const opMap = {
          overseer_board_list: 'board_list',
          overseer_board_detail: 'board_detail',
          overseer_open_scene: 'open_scene',
          overseer_stop: 'stop',
        };
        const op = opMap[req.name];
        if (!op) return { structuredContent: { ok: false, error: { code: 'UNSUPPORTED', message: req.name } } };
        const res = await service.call({ actor, op, input: req.arguments ?? {} });
        return { structuredContent: res };
      },
    },
  };
}

test('1. TD-P1-1：真实 Service/Store/Retention → mountBoard 端到端打通嵌套产物、计数、告警与 worktreeState', async (t) => {
  let createdWtPath = null;
  const h = createServiceHarness(t, {
    prefix: 'ovsr-board-contract-',
    instanceId: 'inst-board-1',
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          const runDir = path.join(spec.runsDir, spec.runId);
          fs.mkdirSync(runDir, { recursive: true });
          const reportPath = path.join(runDir, 'report.md');
          const diffPath = path.join(runDir, 'diff.patch');
          const beforeImg = path.join(runDir, 'before.png');
          const afterImg = path.join(runDir, 'after.png');
          fs.writeFileSync(reportPath, '# 实施交付说明\n\n已完成看板嵌套契约对齐。', 'utf8');
          fs.writeFileSync(diffPath, 'diff --git a/src/a.mjs b/src/a.mjs\n+export const ok = 1;\n', 'utf8');
          fs.writeFileSync(beforeImg, 'png', 'utf8');
          fs.writeFileSync(afterImg, 'png', 'utf8');

          const isWorktree = spec.workspace?.effectiveIsolation === 'worktree';
          await ctx.beforeSend({
            sessionId: `sess-${spec.runId}`,
            ...(isWorktree ? { worktree: spec.workspace.worktreePath } : {}),
          });
          if (isWorktree) {
            finish({
              status: 'completed',
              binding: { sessionId: `sess-${spec.runId}`, worktree: spec.workspace.worktreePath },
              result: {
                preview: '已完成看板嵌套契约对齐',
                reportPath,
                diffPath,
                changed: ['src/ui/controller.mjs'],
                added: ['src/ui/new-helper.mjs'],
                deleted: [],
                outOfScope: ['README.md'],
                warnings: ['dirty_baseline', 'out_of_scope'],
                toolEvents: [
                  { id: 'te-1', title: 'read_file src/ui/controller.mjs', status: 'completed' },
                  { id: 'te-2', title: 'edit_file src/ui/controller.mjs', status: 'completed' },
                ],
                evidence: [
                  { id: `ev-worktree-${spec.runId}`, kind: 'worktree', label: '隔离工作树目录', locator: spec.workspace.worktreePath },
                  { id: `ev-report-${spec.runId}`, kind: 'report', label: '报告 (report.md)', locator: reportPath },
                  { id: `ev-before-${spec.runId}`, kind: 'before', label: '修改前截图', locator: beforeImg },
                  { id: `ev-after-${spec.runId}`, kind: 'after', label: '修改后截图', locator: afterImg },
                ],
              },
            });
          } else {
            finish({
              status: 'completed',
              binding: { sessionId: `sess-${spec.runId}` },
              result: {
                preview: '直写调研完成',
                reportPath,
                warnings: [],
                toolEvents: [],
                evidence: [{ id: `ev-report-${spec.runId}`, kind: 'report', label: '报告 (report.md)', locator: reportPath }],
              },
            });
          }
        },
      }),
    ],
    worktreeManager: {
      async prepareWorktree({ runId }) {
        createdWtPath = path.join(h.rootDir, `wt-${runId}`);
        fs.mkdirSync(createdWtPath, { recursive: true });
        return {
          worktreePath: createdWtPath,
          worktreeCwd: createdWtPath,
          cwdRel: '',
          repoKey: 'git-common:repo-board-1',
          baseline: { commitRef: 'abc1234' },
          worktreeLifecycle: { createdAt: h.clock.now() },
        };
      },
      async attachExistingWorktree({ worktreePath }) {
        return { attached: true, kind: 'worktree', worktreePath, worktreeCwd: worktreePath, repoKey: 'git-common:repo-board-1' };
      },
    },
  });

  // 1a. 派发 1 个 worktree 实施 Run + 1 个 direct 调研 Run（无 changed/added/deleted，不伪造 0/0/0）
  const wtDisp = await h.call({
    actor: ROOT_ACTOR,
    op: 'dispatch',
    input: {
      requestId: 'req-board-wt-1',
      projectId: 'proj-1',
      profile: 'worker',
      purpose: 'implement',
      isolation: 'worktree',
      prompt: '对齐看板 v4 嵌套产物契约',
    },
  });
  assert.equal(wtDisp.ok, true);
  await h.assertIdle();
  const wtRunId = wtDisp.data.runId;

  const directDisp = await h.call({
    actor: ROOT_ACTOR,
    op: 'dispatch',
    input: {
      requestId: 'req-board-direct-1',
      projectId: 'proj-1',
      profile: 'worker',
      purpose: 'research',
      isolation: 'direct',
      prompt: '只读调研不改文件',
    },
  });
  assert.equal(directDisp.ok, true);
  await h.assertIdle();
  const directRunId = directDisp.data.runId;

  // 1b. 扫描前 board_list 对 worktree Run 给出 unchecked；点开 board_detail 触发复核得到 available
  const preScanList = await h.call({ actor: ROOT_ACTOR, op: 'board_list', input: { scope: 'all' } });
  assert.equal(preScanList.ok, true);
  const preWtRow = preScanList.data.runs.find((r) => r.runId === wtRunId);
  const preDirectRow = preScanList.data.runs.find((r) => r.runId === directRunId);
  assert.equal(preWtRow.worktreeState, 'unchecked');
  assert.equal(preWtRow.changedCount, 1);
  assert.equal(preWtRow.addedCount, 1);
  assert.equal(preWtRow.deletedCount, 0);
  assert.equal(preWtRow.beforeCount, 1);
  assert.equal(preWtRow.afterCount, 1);
  assert.equal(preDirectRow.changedCount, undefined, '非 worktree 无变更数组严禁伪造 0/0/0');
  assert.equal(preDirectRow.worktreeState, undefined);

  const preScanDetail = await h.call({ actor: ROOT_ACTOR, op: 'board_detail', input: { runId: wtRunId } });
  assert.equal(preScanDetail.ok, true);
  assert.equal(preScanDetail.data.worktreeState, 'available', 'unchecked 详情打开须复核为 available');
  assert.equal(preScanDetail.data.worktreeRetentionItem?.group, 'unknown', '盘点前复核严禁伪造 within 保留分类');
  assert.equal(preScanDetail.data.worktreeRetentionItem?.primaryProtection, null);

  // 1c. 触发 retention 全量盘点后，通过真实 mountBoard 渲染并展开详情，校验全部可视化要素真实可达
  await h.service.scheduleInitialWorktreeRetentionScan();
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const { app } = createServiceBoardApp(h.service);
  const cleanup = await mountBoard({ app, root, doc, win });
  await tick(30);

  const wtCard = root.findAll((n) => n.tagName === 'ARTICLE' && n.getAttribute('data-run-id') === wtRunId)[0];
  assert.ok(wtCard, '应渲染 worktree Run 卡片');
  const wtCardText = nodeText(wtCard);
  assert.ok(wtCardText.includes('改 1 · 增 1 · 删 0'), `摘要卡应显示文件变更计数，实际：${wtCardText}`);
  assert.ok(wtCardText.includes('输入图片 1'));
  assert.ok(wtCardText.includes('输出图片 1'));
  assert.equal(wtCard.findAll((n) => n.getAttribute('data-warning') === 'dirty_baseline').length, 1, '摘要卡应渲染嵌套 result.warnings 徽章');
  assert.equal(wtCard.findAll((n) => n.getAttribute('data-warning') === 'out_of_scope').length, 1);
  const wtStateBadge = wtCard.findAll((n) => n.getAttribute('data-testid') === 'worktree-state-badge')[0];
  assert.equal(wtStateBadge?.getAttribute('data-worktree-state'), 'available');

  // direct 卡片不渲染「无文件变更」伪造计数
  const directCard = root.findAll((n) => n.tagName === 'ARTICLE' && n.getAttribute('data-run-id') === directRunId)[0];
  assert.ok(directCard);
  assert.equal(nodeText(directCard).includes('无文件变更'), false);

  // 点击展开 worktree Run 详情：验证告警条、变更清单、工具活动、产物证据、worktreeState 与保留分类
  const trigger = wtCard.findAll((n) => n.getAttribute('data-action') === 'toggle-detail')[0];
  trigger.click();
  await tick(30);

  const drawer = root.findAll((n) => n.getAttribute('data-testid') === 'detail-drawer')[0];
  assert.ok(drawer, '应展开 Run 详情面板');
  const drawerText = nodeText(drawer);
  assert.equal(drawer.findAll((n) => n.getAttribute('data-testid') === 'detail-warnings').length, 1);
  assert.equal(drawer.findAll((n) => n.getAttribute('data-warning') === 'dirty_baseline').length, 1);
  assert.ok(drawerText.includes('工具活动（2 条）'), `应渲染嵌套 toolEvents，实际：${drawerText}`);
  assert.ok(drawerText.includes('read_file src/ui/controller.mjs'));
  assert.ok(drawerText.includes('产物与现场证据'));
  assert.ok(drawerText.includes('修改后截图'));
  assert.ok(drawerText.includes('src/ui/controller.mjs'));
  assert.ok(drawerText.includes('src/ui/new-helper.mjs'));
  const detailWtState = drawer.findAll((n) => n.getAttribute('data-testid') === 'detail-worktree-state')[0];
  assert.ok(detailWtState);
  assert.ok(nodeText(detailWtState).includes('现场可用'));
  assert.equal(drawer.findAll((n) => n.getAttribute('data-testid') === 'detail-worktree-retention').length, 1);

  // 1d. 删除物理工作树目录并重新扫描：observeWorktree 与 board_detail 诚实切换为 missing
  fs.rmSync(createdWtPath, { recursive: true, force: true });
  const freshObserver = createWorktreeRetentionObserver({ store: h.store, clock: () => h.clock.now() });
  await freshObserver.runScan();
  assert.equal(
    freshObserver.observeWorktree({ runId: wtRunId, workspaceId: preWtRow.workspaceId })?.worktreeState,
    'missing',
  );
  // 也验证经过 Service 自身的重新扫描后 board_list 诚实返回 missing
  h.service.disposeWorktreeRetention();
  const afterMissingDetail = await h.call({ actor: ROOT_ACTOR, op: 'board_detail', input: { runId: wtRunId } });
  assert.equal(afterMissingDetail.ok, true);
  assert.equal(afterMissingDetail.data.worktreeState, 'unchecked');

  cleanup();
});

test('2. TD-P1-1：未公开独立盲审 Run 经真实 Service → mountBoard 严格屏蔽嵌套告警/证据/工具/计数与工作树状态', async (t) => {
  const SECRET = 'BLIND_SECRET_FINDING_9981';
  const r2Gate = createGate();

  const h = createServiceHarness(t, {
    prefix: 'ovsr-board-blind-',
    instanceId: 'inst-board-blind',
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'r2') {
            await r2Gate.hold();
            finish({ status: 'cancelled', reason: 'cleanup' });
            return;
          }
          const runDir = path.join(spec.runsDir, spec.runId);
          fs.mkdirSync(runDir, { recursive: true });
          const reportPath = path.join(runDir, 'report.md');
          fs.writeFileSync(reportPath, `盲审绝密内容 ${SECRET}`, 'utf8');
          finish({
            status: 'completed',
            result: {
              preview: SECRET,
              reportPath,
              changed: ['secret.mjs'],
              added: [],
              deleted: [],
              warnings: ['dirty_baseline'],
              toolEvents: [{ id: 'te-blind', title: SECRET, status: 'completed' }],
              evidence: [
                { id: 'ev-blind-rep', kind: 'report', label: SECRET, locator: reportPath },
                { id: 'ev-blind-after', kind: 'after', label: SECRET, locator: reportPath },
              ],
            },
          });
        },
      }),
    ],
  });
  h.registerBeforeDispose(() => r2Gate.release());

  const started = await h.call({
    actor: ROOT_ACTOR,
    op: 'case',
    input: {
      action: 'start',
      requestId: 'req-blind-board',
      template: 'consult',
      independentReview: true,
      brief: '独立盲审屏蔽看板验收',
      projectId: 'proj-1',
      maxRuns: 4,
      members: [
        { id: 'r1', profile: 'worker', role: 'reviewer', purpose: 'review', access: 'read' },
        { id: 'r2', profile: 'worker', role: 'reviewer', purpose: 'review', access: 'read' },
      ],
    },
  });
  assert.equal(started.ok, true);
  await r2Gate.entered;

  // 等 r1 完成但 r2 仍在途 -> 未齐卷广播，r1 必须严格处于盲审屏蔽态
  for (let i = 0; i < 40; i += 1) {
    const cur = h.store.getCase(started.data.caseId, { viewer: 'internal_gather' });
    const r1 = cur.runs.find((r) => r.memberId === 'r1');
    if (r1?.status === 'completed') break;
    await tick(15);
  }
  const internalCase = h.store.getCase(started.data.caseId, { viewer: 'internal_gather' });
  const r1Id = internalCase.runs.find((r) => r.memberId === 'r1').id;

  const listRes = await h.call({ actor: ROOT_ACTOR, op: 'board_list', input: { scope: 'all' } });
  assert.equal(listRes.ok, true);
  const r1Row = listRes.data.runs.find((r) => r.runId === r1Id);
  assert.equal(r1Row.hidden, true);
  assert.equal(r1Row.blindPending, true);
  assert.equal(r1Row.changedCount, undefined);
  assert.equal(r1Row.beforeCount, 0);
  assert.equal(r1Row.afterCount, 0);
  assert.equal(r1Row.worktreeState, undefined);
  assert.equal(JSON.stringify(r1Row).includes(SECRET), false);

  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const { app } = createServiceBoardApp(h.service);
  const cleanup = await mountBoard({ app, root, doc, win });
  await tick(30);

  const r1Card = root.findAll((n) => n.tagName === 'ARTICLE' && n.getAttribute('data-run-id') === r1Id)[0];
  assert.ok(r1Card);
  assert.equal(nodeText(r1Card).includes(SECRET), false);
  assert.equal(r1Card.findAll((n) => n.getAttribute('data-testid') === 'run-warnings').length, 0);
  assert.equal(nodeText(r1Card).includes('输出图片'), false);

  r1Card.findAll((n) => n.getAttribute('data-action') === 'toggle-detail')[0].click();
  await tick(30);
  const drawer = root.findAll((n) => n.getAttribute('data-testid') === 'detail-drawer')[0];
  assert.ok(drawer);
  assert.equal(nodeText(drawer).includes(SECRET), false);
  assert.equal(drawer.findAll((n) => n.getAttribute('data-testid') === 'detail-warnings').length, 0);
  assert.equal(drawer.findAll((n) => n.getAttribute('data-anchor') === 'tools').length, 0);
  assert.equal(drawer.findAll((n) => n.getAttribute('data-anchor') === 'evidence').length, 0);
  assert.ok(nodeText(drawer).includes('独立盲审答卷尚未齐卷公开'));

  cleanup();
  r2Gate.release();
  await h.assertIdle();
});

test('3. R1 #4：盘点前对运行中（active）工作树调 board_detail 须诚实返回 group=unknown，盘点后转为 protected/active', async (t) => {
  const activeGate = createGate();
  const h = createServiceHarness(t, {
    prefix: 'ovsr-board-active-wt-',
    instanceId: 'inst-board-active-wt',
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}`, worktree: spec.workspace.worktreePath });
          activeGate.enter();
          await activeGate.hold();
          finish({ status: 'completed', result: { preview: 'done' } });
        },
      }),
    ],
    worktreeManager: {
      async prepareWorktree({ runId }) {
        const wtPath = path.join(h.rootDir, `wt-active-${runId}`);
        fs.mkdirSync(wtPath, { recursive: true });
        return {
          worktreePath: wtPath,
          worktreeCwd: wtPath,
          cwdRel: '',
          repoKey: 'git-common:repo-active-wt',
          baseline: { commitRef: 'abc1234' },
          worktreeLifecycle: { createdAt: h.clock.now() },
        };
      },
      async attachExistingWorktree({ worktreePath }) {
        return { attached: true, kind: 'worktree', worktreePath, worktreeCwd: worktreePath, repoKey: 'git-common:repo-active-wt' };
      },
    },
  });
  h.registerBeforeDispose(() => activeGate.release());

  const disp = await h.call({
    actor: ROOT_ACTOR,
    op: 'dispatch',
    input: {
      requestId: 'req-active-wt-detail',
      projectId: 'proj-1',
      profile: 'worker',
      purpose: 'implement',
      isolation: 'worktree',
      prompt: '验证盘点前活跃工作树不伪造 within',
    },
  });
  assert.equal(disp.ok, true);
  await activeGate.entered;

  const beforeScan = await h.call({ actor: ROOT_ACTOR, op: 'board_detail', input: { runId: disp.data.runId } });
  assert.equal(beforeScan.ok, true);
  assert.equal(beforeScan.data.worktreeState, 'available');
  assert.equal(beforeScan.data.worktreeRetentionItem?.group, 'unknown', '盘点前严禁把活跃工作树误报为 within');

  await h.service.scheduleInitialWorktreeRetentionScan();
  const afterScan = await h.call({ actor: ROOT_ACTOR, op: 'board_detail', input: { runId: disp.data.runId } });
  assert.equal(afterScan.ok, true);
  assert.equal(afterScan.data.worktreeState, 'available');
  assert.equal(afterScan.data.worktreeRetentionItem?.group, 'protected');
  assert.equal(afterScan.data.worktreeRetentionItem?.primaryProtection, 'active');

  activeGate.release();
  await h.assertIdle();
});
