// Case 开案首轮启动规划子模块（Sidecar 层）：仅负责派发建案事务内已原子预留的初始 Runs。
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import { findCaseMember } from './peer.mjs';

/**
 * 创建开案首轮启动器（已移除废弃的旧版补预留兜底分支；建案事务统一原子预留全模板初始 Runs）。
 */
export function createAdvanceStart(ctx) {
  const { store, dispatcher, scheduleLaunchBatch, getPostByIdInternal, getLatestControlPost } = ctx;

  async function advanceOnCaseStart({
    caseRecord,
    precheckedCapsByMemberId = null,
    dispatcher: dispatcherOverride = null,
  }) {
    const d = dispatcherOverride ?? dispatcher;
    const fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state !== 'running') return { action: 'noop' };

    const existingRuns = Array.isArray(fresh.runs) ? fresh.runs : [];
    if (existingRuns.length === 0) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `${fresh.template} 委托缺少预留的初始 Run（caseId=${fresh.id}）。`,
        { reason: `${fresh.template}_initial_run_missing` },
      );
    }

    scheduleLaunchBatch(
      existingRuns.map((r) => {
        const rawMember = findCaseMember(fresh, r.memberId);
        const member = fresh.template === 'review_loop' && r.access === 'write'
          ? { ...rawMember, purpose: r.purpose || 'implement', access: 'write' }
          : rawMember;
        return {
          caseRecord: fresh,
          run: r,
          member,
          triggerPost: getPostByIdInternal(fresh, r.triggerPostId) ?? getLatestControlPost(fresh),
          precheckedCaps: precheckedCapsByMemberId?.[r.memberId],
          dispatcher: d,
        };
      }),
    );
    return { action: 'launched', runs: existingRuns };
  }

  return { advanceOnCaseStart };
}
