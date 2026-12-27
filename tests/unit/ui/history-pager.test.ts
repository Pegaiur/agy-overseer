// tests/unit/ui/history-pager.test.ts — 历史时间印记、折叠前最早时间、统一历史加载节点与双游标竞态纯单测（零 DOM / 零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createBoardController,
  createInitialBoardState,
  type McpAppLike,
  type McpToolResultLike,
} from '@ovsr/ui';
import {
  deriveHistoryPagerDisplay,
  formatSessionDateBadge,
} from '../../../packages/ui/src/history-pager.ts';
import { getBoardViewSnapshot } from '../../../packages/ui/src/state-snapshot.ts';
import { makeCase, makeRun } from '../../support/ui-fixtures.ts';

function localIso(year: number, month: number, day: number, hour: number, minute: number): string {
  return new Date(year, month - 1, day, hour, minute, 0, 0).toISOString();
}

test('formatSessionDateBadge：按本地日历精确区分为今天/昨天/周X/同年MM-DD/跨年与未来时钟漂移', () => {
  // 2026-12-27 为周日，本地周一为 2026-12-21
  const nowMs = new Date(2026, 11, 27, 20, 30, 0, 0).getTime();

  assert.equal(formatSessionDateBadge(localIso(2026, 12, 27, 9, 5), nowMs), '今天 09:05');
  assert.equal(formatSessionDateBadge(localIso(2026, 12, 26, 18, 42), nowMs), '昨天 18:42');
  assert.equal(formatSessionDateBadge(localIso(2026, 12, 23, 14, 15), nowMs), '周三 14:15');
  assert.equal(formatSessionDateBadge(localIso(2026, 12, 21, 0, 1), nowMs), '周一 00:01');
  assert.equal(formatSessionDateBadge(localIso(2026, 12, 20, 23, 59), nowMs), '12-20');
  assert.equal(formatSessionDateBadge(localIso(2025, 11, 8, 12, 0), nowMs), '2025-11-08');
  // 未来时钟漂移不误归「今天」或「本周」
  assert.equal(formatSessionDateBadge(localIso(2026, 12, 28, 8, 10), nowMs), '12-28 08:10');
  // 兼容纯数字 epoch 毫秒串与非法值
  const epochMsStr = String(new Date(2026, 11, 26, 11, 20, 0, 0).getTime());
  assert.equal(formatSessionDateBadge(epochMsStr, nowMs), '昨天 11:20');
  assert.equal(formatSessionDateBadge('', nowMs), '');
  assert.equal(formatSessionDateBadge('not-a-date', nowMs), '');

  // 周一场景下，「昨天」为周日且早于本周一，仍正确识别为「昨天」而非「本周」
  const mondayNow = new Date(2026, 11, 28, 10, 0, 0, 0).getTime();
  assert.equal(formatSessionDateBadge(localIso(2026, 12, 27, 22, 15), mondayNow), '昨天 22:15');
  assert.equal(formatSessionDateBadge(localIso(2026, 12, 26, 22, 15), mondayNow), '12-26');
});

test('deriveHistoryPagerDisplay：覆盖 bootstrapOnly、空历史、折叠前最早时间、unknownLoadedOnly 诚实提示与恢复失败态', () => {
  const nowMs = new Date(2026, 11, 27, 20, 30, 0, 0).getTime();
  const state = createInitialBoardState();

  // 1. bootstrapOnly（fullListReceived=false）永不渲染底部节点
  state.runs = [makeRun({ runId: 'r1', status: 'completed', updatedAt: localIso(2026, 12, 27, 15, 0) })];
  state.nextCursor = 'cur-1';
  assert.equal(deriveHistoryPagerDisplay(getBoardViewSnapshot(state), nowMs).visible, false);

  // 2. fullListReceived=true 但无历史且无续页 -> 隐藏（避免与「暂无历史记录。」重复）
  state.fullListReceived = true;
  state.runs = [];
  state.nextCursor = null;
  state.stateVersion += 1;
  assert.equal(deriveHistoryPagerDisplay(getBoardViewSnapshot(state), nowMs).visible, false);

  // 3. 折叠前派生 earliestHistoryUpdatedAt：第 3 条被 recent 折叠或整卡 collapsed 后，最早时间仍保持恒定
  const tNew = localIso(2026, 12, 27, 18, 0);
  const tMid = localIso(2026, 12, 27, 12, 0);
  const tOldest = localIso(2026, 12, 26, 9, 30);
  state.runs = [
    makeRun({ runId: 'r-new', caseId: 'c-1', conversationId: 'conv-1', status: 'completed', updatedAt: tNew }),
    makeRun({ runId: 'r-mid', caseId: 'c-2', conversationId: 'conv-1', status: 'completed', updatedAt: tMid }),
    makeRun({ runId: 'r-old', caseId: 'c-3', conversationId: 'conv-1', status: 'completed', updatedAt: tOldest }),
  ];
  state.nextCursor = 'cur-more';
  state.stateVersion += 1;
  const recentDisplay = deriveHistoryPagerDisplay(getBoardViewSnapshot(state), nowMs);
  assert.equal(recentDisplay.visible, true);
  assert.equal(recentDisplay.state, 'more');
  assert.equal(recentDisplay.earliestIso, tOldest);
  assert.equal(recentDisplay.earliestLabel, '昨天 09:30');

  state.historyLaneOverrides.set('conv:conv-1', 'collapsed');
  state.stateVersion += 1;
  const collapsedDisplay = deriveHistoryPagerDisplay(getBoardViewSnapshot(state), nowMs);
  assert.equal(collapsedDisplay.earliestIso, tOldest, '折叠历史会话卡不得令底部最早时间跳变');

  // 4. unknownLoadedOnly：有续页时提示清除后可加载，无续页时不虚假承诺有更早历史
  state.unknownLoadedOnly = true;
  state.stateVersion += 1;
  const unknownWithMore = deriveHistoryPagerDisplay(getBoardViewSnapshot(state), nowMs);
  assert.equal(unknownWithMore.state, 'unknown-only');
  assert.equal(unknownWithMore.buttonAction, null);
  assert.ok(unknownWithMore.terminalText?.includes('清除筛选后可加载更早历史'));

  state.nextCursor = null;
  state.runs = [
    makeRun({
      runId: 'r-unk',
      caseId: 'c-unk',
      status: 'unknown',
      releasedAt: null,
      updatedAt: tOldest,
    }),
  ];
  state.cases = [];
  state.stateVersion += 1;
  const unknownNoMore = deriveHistoryPagerDisplay(getBoardViewSnapshot(state), nowMs);
  assert.equal(unknownNoMore.visible, false, '无续页且历史区为空时隐藏底部节点，绝不虚假承诺更早历史');

  // 5. 游标恢复中与恢复失败态均不得误报「没有更早的记录了」
  state.unknownLoadedOnly = false;
  state.runs = [
    makeRun({ runId: 'r-rec', caseId: 'c-rec', status: 'completed', updatedAt: tOldest }),
  ];
  state.tailRecoveryState = 'recovering';
  state.stateVersion += 1;
  const recovering = deriveHistoryPagerDisplay(getBoardViewSnapshot(state), nowMs);
  assert.equal(recovering.visible, true);
  assert.equal(recovering.state, 'recovering');
  assert.equal(recovering.buttonAction, null);
  assert.equal(recovering.terminalText?.includes('没有更早的记录了'), false);

  state.tailRecoveryState = 'failed';
  state.stateVersion += 1;
  const recoveryFailed = deriveHistoryPagerDisplay(getBoardViewSnapshot(state), nowMs);
  assert.equal(recoveryFailed.state, 'recovery-failed');
  assert.equal(recoveryFailed.buttonAction, 'retry-refresh-history');
  assert.equal(recoveryFailed.terminalText?.includes('没有更早的记录了'), false);
});

test('loadMoreHistory：单次双游标联发、单侧防复活、静默轮询保留反馈、非空游标偏移防漏项与跨筛选 token 隔离', async () => {
  const listCalls: Array<Record<string, unknown>> = [];
  let page1RunCursor = 'r-cur-B';
  let holdNextTail: { resolve: ((value: McpToolResultLike) => void) | null } = { resolve: null };
  let failRefresh = false;

  const rA = makeRun({ runId: 'r-A', caseId: 'c-A', conversationId: 'conv-1', status: 'completed', updatedAt: '2026-12-27T10:02:00.000Z' });
  const rB = makeRun({ runId: 'r-B', caseId: 'c-B', conversationId: 'conv-1', status: 'completed', updatedAt: '2026-12-27T10:01:00.000Z' });
  const rC = makeRun({ runId: 'r-C', caseId: 'c-C', conversationId: 'conv-2', status: 'completed', updatedAt: '2026-12-26T09:00:00.000Z' });
  const rD = makeRun({ runId: 'r-D', caseId: 'c-D', conversationId: 'conv-3', status: 'completed', updatedAt: '2026-12-25T09:00:00.000Z' });
  const c1 = makeCase({ caseId: 'c-1', state: 'closed', conversationId: 'conv-1', updatedAt: '2026-12-27T10:00:00.000Z' });
  const c2 = makeCase({ caseId: 'c-2', state: 'closed', conversationId: 'conv-2', updatedAt: '2026-12-26T08:00:00.000Z' });

  const app: McpAppLike = {
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      assert.equal(name, 'overseer_board_list');
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      listCalls.push(args);

      if (
        holdNextTail.resolve === null &&
        (args['cursor'] === 'r-cur-B' ||
          args['cursor'] === 'r-cur-slow' ||
          args['cursor'] === 'r-cur-slow-2')
      ) {
        return await new Promise<McpToolResultLike>((resolve) => {
          holdNextTail.resolve = resolve;
        });
      }
      if (args['cursor'] === 'r-cur-stale' && args['casesCursor'] === 'c-cur-stale') {
        return {
          structuredContent: {
            ok: false,
            error: { code: 'STALE_CONTROL', message: 'stale both', reason: 'stale_cursor', next: 'query_status' },
          },
        };
      }
      if (args['cursor'] === 'r-cur-only') {
        // 模拟真实后端：单侧翻 runs 时另一侧仍顺带返回 cases 首屏和游标，前端必须忽略且绝不复活 casesNextCursor
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: 'sc-1',
              runs: [rD],
              cases: [c1],
              nextCursor: null,
              casesNextCursor: 'c-resurrect-forbidden',
            },
          },
        };
      }
      if (failRefresh) {
        return { structuredContent: { ok: false, error: { code: 'IPC_TIMEOUT', message: 'refresh down' } } };
      }
      return {
        structuredContent: {
          ok: true,
          data: {
            instanceId: 'sc-1',
            runs: [rA, rB],
            cases: [c1],
            nextCursor: page1RunCursor,
            casesNextCursor: 'c-cur-1',
          },
        },
      };
    },
  };

  const state = createInitialBoardState();
  state.hasServerTools = true;
  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => false });

  await controller.refreshList();

  // 1. 首屏游标非空漂移（r-cur-B -> r-cur-A）：在途双侧尾页必须被拒收，杜绝永久漏项
  const driftPromise = controller.loadMoreHistory();
  assert.ok(holdNextTail.resolve);
  page1RunCursor = 'r-cur-A';
  await controller.refreshList({ silent: true });
  assert.equal(controller.getSnapshot().nextCursor, 'r-cur-A');
  holdNextTail.resolve!({
    structuredContent: {
      ok: true,
      data: { instanceId: 'sc-1', runs: [rC], cases: [c2], nextCursor: null, casesNextCursor: null },
    },
  });
  holdNextTail = { resolve: null };
  assert.equal(await driftPromise, false, '起始游标已偏移时迟到双侧尾页必须拒收');
  assert.deepEqual(
    controller.getSnapshot().runs.map((r) => r.runId),
    ['r-A', 'r-B'],
    '不得混入错位尾页',
  );
  assert.equal(controller.getSnapshot().nextCursor, 'r-cur-A', '保留最新首屏游标供下次点击');

  // 2. 正常双游标单次联发（includeCatalog: false）-> 合并双侧 + 产生追加反馈，且后续 3s 静默轮询保留反馈
  page1RunCursor = 'r-cur-B';
  await controller.refreshList();
  const bothPromise = controller.loadMoreHistory();
  assert.ok(holdNextTail.resolve);
  holdNextTail.resolve!({
    structuredContent: {
      ok: true,
      data: { instanceId: 'sc-1', runs: [rC], cases: [c2], nextCursor: 'r-cur-only', casesNextCursor: null },
    },
  });
  holdNextTail = { resolve: null };
  assert.equal(await bothPromise, true);
  const lastBothCall = listCalls.at(-1)!;
  assert.equal(lastBothCall['cursor'], 'r-cur-B');
  assert.equal(lastBothCall['casesCursor'], 'c-cur-1');
  assert.equal(lastBothCall['includeCatalog'], false);
  const afterBoth = controller.getSnapshot();
  assert.equal(afterBoth.nextCursor, 'r-cur-only');
  assert.equal(afterBoth.casesNextCursor, null);
  assert.equal(afterBoth.lastHistoryLoadFeedback?.newLaneCount, 1);

  await controller.refreshList({ silent: true });
  assert.equal(
    controller.getSnapshot().lastHistoryLoadFeedback?.newLaneCount,
    1,
    '静默轮询不得抹除刚产生的历史加载反馈',
  );

  // 3. 单侧续页（仅 runs 有游标）：服务端顺带返回 cases 首屏与游标时绝不复活 casesNextCursor
  assert.equal(await controller.loadMoreHistory(), true);
  const afterSingle = controller.getSnapshot();
  assert.equal(afterSingle.nextCursor, null);
  assert.equal(afterSingle.casesNextCursor, null, '单侧推进严禁复活已耗尽的 casesNextCursor');
  assert.ok(afterSingle.runs.some((r) => r.runId === 'r-D'));

  // 4. 筛选切换中断慢翻页：token 立即解锁，新筛选再起慢请求 #2，旧请求 #1 迟到绝不误清 #2 的加载态
  page1RunCursor = 'r-cur-slow';
  await controller.updateFilters({ projectId: 'proj-slow' });
  const slowPromise1 = controller.loadMoreHistory();
  assert.ok(holdNextTail.resolve);
  const slowResolver1 = holdNextTail.resolve!;
  holdNextTail = { resolve: null };
  assert.equal(controller.getSnapshot().loadingMoreRuns, true);

  page1RunCursor = 'r-cur-slow-2';
  await controller.updateFilters({ adapter: 'agy-acp' });
  assert.equal(controller.getSnapshot().loadingMoreRuns, false, '切换筛选后必须立即复位旧分页加载态');
  assert.equal(controller.getSnapshot().lastHistoryLoadFeedback, null, '切换筛选必须清空旧批次反馈');

  const slowPromise2 = controller.loadMoreHistory();
  assert.ok(holdNextTail.resolve);
  const slowResolver2 = holdNextTail.resolve!;
  holdNextTail = { resolve: null };
  assert.equal(controller.getSnapshot().loadingMoreRuns, true);

  // 旧慢请求 #1 迟到返回，绝不得清掉新请求 #2 的 loadingMoreRuns
  slowResolver1({
    structuredContent: {
      ok: true,
      data: { instanceId: 'sc-1', runs: [rC], cases: [c2], nextCursor: null, casesNextCursor: null },
    },
  });
  assert.equal(await slowPromise1, false);
  assert.equal(controller.getSnapshot().loadingMoreRuns, true, '旧请求 #1 迟到不得过早解锁新请求 #2');

  slowResolver2({
    structuredContent: {
      ok: true,
      data: { instanceId: 'sc-1', runs: [rD], cases: [c2], nextCursor: null, casesNextCursor: null },
    },
  });
  assert.equal(await slowPromise2, true);
  assert.equal(controller.getSnapshot().loadingMoreRuns, false);

  // 5. more_both 遇 stale_cursor 且恢复刷新失败 -> 清双侧游标、清旧粘滞错误位并置 tailRecoveryState='failed'；后续筛选失败回滚保留 failed 态
  state.nextCursor = 'r-cur-stale';
  state.casesNextCursor = 'c-cur-stale';
  state.errorBanner = '旧的写后核实指引';
  state.errorBannerSticky = true;
  failRefresh = true;
  assert.equal(await controller.loadMoreHistory(), false);
  const afterFail = controller.getSnapshot();
  assert.equal(afterFail.nextCursor, null);
  assert.equal(afterFail.casesNextCursor, null);
  assert.equal(afterFail.tailRecoveryState, 'failed');
  assert.equal(state.errorBannerSticky, false, 'more_both 命中 stale_cursor 必须清零旧粘滞位');

  // 恢复失败后尝试切换筛选再次失败并回滚 -> 不得清除 tailRecoveryState 而误报耗尽
  assert.equal(await controller.updateFilters({ projectId: 'proj-fail-rollback' }), false);
  assert.equal(
    controller.getSnapshot().tailRecoveryState,
    'failed',
    '筛选失败回滚必须保留 tailRecoveryState 以便继续显示重试入口',
  );

  // 6. unknownLoadedOnly=true 硬拒远端翻页
  state.nextCursor = 'r-cur-only';
  controller.toggleUnknownLoadedOnly(true);
  assert.equal(await controller.loadMoreHistory(), false);
});

test('P1-1 / P1-2 回归：stale_cursor 过期恢复请求 A 晚于新筛选成功请求 B 返回时，绝不污染新筛选的 tailRecoveryState', async () => {
  const recoverySlot: { resolve: ((value: McpToolResultLike) => void) | null } = { resolve: null };
  let staleOnce = true;

  const r1 = makeRun({ runId: 'r-rec-1', caseId: 'c-rec-1', status: 'completed', updatedAt: '2026-12-27T10:00:00.000Z' });
  const rNew = makeRun({ runId: 'r-rec-new', caseId: 'c-rec-new', status: 'completed', updatedAt: '2026-12-27T11:00:00.000Z' });

  const app: McpAppLike = {
    async callServerTool({ arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (args['cursor'] === 'cur-stale-race') {
        staleOnce = false;
        return {
          isError: true,
          structuredContent: {
            ok: false,
            error: { code: 'STALE_CONTROL', message: 'stale', reason: 'stale_cursor', next: 'query_status' },
          },
        };
      }
      if (args['projectId'] === 'proj-b') {
        return {
          structuredContent: {
            ok: true,
            data: { instanceId: 'sc-race', runs: [rNew], cases: [], nextCursor: null, casesNextCursor: null },
          },
        };
      }
      if (!staleOnce && recoverySlot.resolve === null) {
        return await new Promise<McpToolResultLike>((resolve) => {
          recoverySlot.resolve = resolve;
        });
      }
      return {
        structuredContent: {
          ok: true,
          data: { instanceId: 'sc-race', runs: [r1], cases: [], nextCursor: 'cur-stale-race', casesNextCursor: null },
        },
      };
    },
  };

  const state = createInitialBoardState();
  state.hasServerTools = true;
  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => false });

  await controller.refreshList();
  // 1. 触发 stale_cursor -> 进入 recovering 态并挂起恢复刷新 A
  const recoveryLoadPromise = controller.loadMoreHistory();
  for (let i = 0; i < 10 && recoverySlot.resolve === null; i += 1) {
    await Promise.resolve();
  }
  assert.ok(recoverySlot.resolve, '恢复刷新 A 已挂起');
  assert.equal(
    controller.getSnapshot().tailRecoveryState,
    'recovering',
    '恢复请求在途必须处于 recovering 而非误报耗尽',
  );

  // 2. 用户切换筛选至 proj-b，新请求 B 先成功返回且无续页
  assert.equal(await controller.updateFilters({ projectId: 'proj-b' }), true);
  assert.equal(controller.getSnapshot().tailRecoveryState, 'idle');

  // 3. 过期的恢复请求 A 随后以失败返回 -> 必须被代次守卫静默丢弃，绝不覆写 proj-b 的 tailRecoveryState
  recoverySlot.resolve!({
    isError: true,
    structuredContent: { ok: false, error: { code: 'IPC_TIMEOUT', message: 'stale recovery timeout' } },
  });
  assert.equal(await recoveryLoadPromise, false);
  const finalSnap = controller.getSnapshot();
  assert.equal(finalSnap.tailRecoveryState, 'idle', '过期恢复请求严禁污染新筛选的恢复态');
  assert.equal(
    deriveHistoryPagerDisplay(finalSnap).state,
    'complete',
    '新筛选单页有历史数据应正常呈现终态，而非误报分页游标刷新失败',
  );
});
