// packages/ui/src/request-guard.ts — 统一异步请求上下文捕获与竞态失效守卫（纯 TS，零 DOM）

import type { BoardState } from './state-model.ts';

export interface CapturedRequestContext {
  readonly filterGeneration: number;
  readonly instanceId: string | null;
  readonly conversationId: string | null;
  readonly runPageEpoch: number;
  readonly casePageEpoch: number;
  /** 仅校验看板未销毁且会话/实例未切换（适用于不随筛选重置的产物切片加载）。 */
  isSessionValid(): boolean;
  /** 校验未销毁、实例/会话未切换且筛选代次未推进（适用于 Run/Case 详情加载）。 */
  isFilterAndSessionValid(): boolean;
  /** 校验单侧游标分页仍归属同一筛选代次、分页代次与实例/会话（适用于 loadMoreRuns / loadMoreCases）。 */
  isPageValid(side: 'runs' | 'cases'): boolean;
}

/** 捕获请求发起瞬间的状态代次与会话身份，用于异步返回时统一拦截过期响应。 */
export function captureRequestContext(
  state: BoardState,
  isDisposed: () => boolean,
): CapturedRequestContext {
  const filterGeneration = state.filterGeneration;
  const instanceId = state.instanceId;
  const conversationId = state.conversationId;
  const runPageEpoch = state.runPageEpoch;
  const casePageEpoch = state.casePageEpoch;

  function isSessionValid(): boolean {
    if (isDisposed()) return false;
    if (instanceId !== null && state.instanceId !== instanceId) return false;
    if (conversationId !== null && state.conversationId !== conversationId) return false;
    return true;
  }

  function isFilterAndSessionValid(): boolean {
    return isSessionValid() && state.filterGeneration === filterGeneration;
  }

  function isPageValid(side: 'runs' | 'cases'): boolean {
    if (!isFilterAndSessionValid()) return false;
    return side === 'runs'
      ? state.runPageEpoch === runPageEpoch
      : state.casePageEpoch === casePageEpoch;
  }

  return {
    filterGeneration,
    instanceId,
    conversationId,
    runPageEpoch,
    casePageEpoch,
    isSessionValid,
    isFilterAndSessionValid,
    isPageValid,
  };
}
