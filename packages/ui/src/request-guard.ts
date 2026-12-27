// packages/ui/src/request-guard.ts — 统一异步请求上下文捕获与竞态失效守卫（纯 TS，零 DOM）

import type { BoardState } from './state-model.ts';

export type PaginationGuardSide = 'runs' | 'cases' | 'both';

export interface CapturedRequestContext {
  readonly filterGeneration: number;
  readonly instanceId: string | null;
  readonly conversationId: string | null;
  readonly runPageEpoch: number;
  readonly casePageEpoch: number;
  readonly nextCursor: string | null;
  readonly casesNextCursor: string | null;
  /** 仅校验看板未销毁且会话/实例未切换（适用于不随筛选重置的产物切片加载）。 */
  isSessionValid(): boolean;
  /** 校验未销毁、实例/会话未切换且筛选代次未推进（适用于 Run/Case 详情加载）。 */
  isFilterAndSessionValid(): boolean;
  /** 校验单侧或双侧游标分页仍归属同一筛选代次、分页代次、起始游标与实例/会话（防首屏游标非空漂移致永久漏项）。 */
  isPageValid(side: PaginationGuardSide): boolean;
}

/** 捕获请求发起瞬间的状态代次、起始游标与会话身份，用于异步返回时统一拦截过期响应。 */
export function captureRequestContext(
  state: BoardState,
  isDisposed: () => boolean,
): CapturedRequestContext {
  const filterGeneration = state.filterGeneration;
  const instanceId = state.instanceId;
  const conversationId = state.conversationId;
  const runPageEpoch = state.runPageEpoch;
  const casePageEpoch = state.casePageEpoch;
  const nextCursor = state.nextCursor;
  const casesNextCursor = state.casesNextCursor;

  function isSessionValid(): boolean {
    if (isDisposed()) return false;
    if (instanceId !== null && state.instanceId !== instanceId) return false;
    if (conversationId !== null && state.conversationId !== conversationId) return false;
    return true;
  }

  function isFilterAndSessionValid(): boolean {
    return isSessionValid() && state.filterGeneration === filterGeneration;
  }

  function isPageValid(side: PaginationGuardSide): boolean {
    if (!isFilterAndSessionValid()) return false;
    if (side === 'runs') {
      return state.runPageEpoch === runPageEpoch && state.nextCursor === nextCursor;
    }
    if (side === 'cases') {
      return state.casePageEpoch === casePageEpoch && state.casesNextCursor === casesNextCursor;
    }
    return (
      state.runPageEpoch === runPageEpoch &&
      state.casePageEpoch === casePageEpoch &&
      state.nextCursor === nextCursor &&
      state.casesNextCursor === casesNextCursor
    );
  }

  return {
    filterGeneration,
    instanceId,
    conversationId,
    runPageEpoch,
    casePageEpoch,
    nextCursor,
    casesNextCursor,
    isSessionValid,
    isFilterAndSessionValid,
    isPageValid,
  };
}
