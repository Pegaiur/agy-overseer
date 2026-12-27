// packages/sidecar/src/image-delivery-policy.ts — 按成员实探有效能力交集判定图片准入、交接与逐席投递策略

import {
  ContractError,
  ERROR_CODES,
  STATIC_DRIVER_CAPABILITIES,
  narrowDriverCapabilities,
  type CanonicalDriverId,
  type CompiledCasePlan,
  type DriverProbeResult,
  type DriverRegistryPort,
  type WorkersConfigSnapshot,
} from '@ovsr/protocol';
import type { LaunchRunRequest } from './dispatch-parse.ts';
import type { PeerInlineHub } from './peer-inline.ts';
import { computeAvailableWorkerAlternatives } from './workers.ts';

async function probeAdapterOnce(params: {
  readonly adapter: string;
  readonly drivers: DriverRegistryPort;
  readonly probeCache?: Map<string, DriverProbeResult | undefined>;
  readonly probeTimeoutMs?: number;
}): Promise<DriverProbeResult | undefined> {
  const { adapter, drivers, probeCache, probeTimeoutMs } = params;
  if (probeCache && probeCache.has(adapter)) {
    return probeCache.get(adapter);
  }
  if (!drivers.hasAdapter(adapter) || typeof drivers.probe !== 'function') {
    return undefined;
  }
  const probeOpts = probeTimeoutMs !== undefined ? { timeoutMs: probeTimeoutMs } : undefined;
  const result = await drivers.probe(adapter, probeOpts);
  probeCache?.set(adapter, result);
  return result;
}

export interface AdapterImageSupportAssessment {
  readonly available: boolean;
  readonly supportsImages: boolean;
  readonly unavailableReason?: string;
}

/**
 * 区分「驱动不可用」与「驱动可用但缺少图片能力」（P1-5）：
 * 严禁把探测超时/驱动不可用误判为单纯不支持图片并静默剥离图片继续启动。
 */
export function assessAdapterImageSupport(params: {
  readonly adapter: string;
  readonly drivers: DriverRegistryPort;
  readonly probeResult?: DriverProbeResult;
}): AdapterImageSupportAssessment {
  const { adapter, drivers, probeResult } = params;
  if (!drivers.hasAdapter(adapter)) {
    return { available: false, supportsImages: false, unavailableReason: 'driver_not_registered' };
  }
  if (probeResult && !probeResult.available) {
    return {
      available: false,
      supportsImages: false,
      unavailableReason: probeResult.reason ?? 'driver_unavailable',
    };
  }
  if (typeof drivers.resolveEffectiveCapabilities === 'function') {
    const eff = drivers.resolveEffectiveCapabilities(adapter, {
      ...(probeResult ? { probeResult } : {}),
      required: { supportsImages: true },
    });
    if (eff.reason === 'driver_unavailable') {
      return {
        available: false,
        supportsImages: false,
        unavailableReason: eff.unsatisfied[0] ?? 'driver_unavailable',
      };
    }
    return { available: true, supportsImages: eff.ok && eff.capabilities.supportsImages === true };
  }
  const staticCaps = STATIC_DRIVER_CAPABILITIES[adapter as CanonicalDriverId];
  const supportsImages = staticCaps
    ? narrowDriverCapabilities(staticCaps, probeResult?.capabilities).supportsImages === true
    : probeResult?.capabilities.supportsImages === true;
  return { available: true, supportsImages };
}

/** 基于驱动实探结果与静态能力交集判定 adapter 当前有效 supportsImages。 */
export function evaluateAdapterImageSupport(params: {
  readonly adapter: string;
  readonly drivers: DriverRegistryPort;
  readonly probeResult?: DriverProbeResult;
}): boolean {
  const assessed = assessAdapterImageSupport(params);
  return assessed.available && assessed.supportsImages;
}

export interface MultiMemberImagePolicyResult {
  readonly supportedParticipants: readonly string[];
  readonly unsupportedParticipants: readonly string[];
}

/**
 * 多成员带图建案准入（契约 C）：
 * - 仅按编译后 plan.participants（普通 consult 全员、全顾问 salon 全员、常规 salon/review_loop 仅参与席，不含 standby advisor）汇总实探 supportsImages；
 * - 若参与席全不支持图片，Fail-Closed 报 UNSUPPORTED 并列出缺失参与席与 alternatives；
 * - 若至少 1 席参与席支持图片，允许混排建案，不支持席在启动期按能力剥离并注入 [未附图片附件说明]。
 */
export async function assertMultiMemberImagePolicy(params: {
  readonly plan: CompiledCasePlan;
  readonly config: WorkersConfigSnapshot;
  readonly drivers: DriverRegistryPort;
  readonly probeCache?: Map<string, DriverProbeResult | undefined>;
}): Promise<MultiMemberImagePolicyResult> {
  const { plan, config, drivers } = params;
  const probeCache = params.probeCache ?? new Map<string, DriverProbeResult | undefined>();
  const probeTimeoutMs = config.probeTimeoutMs ?? undefined;
  const memberById = new Map(plan.members.map((m) => [m.id, m]));

  const supportedParticipants: string[] = [];
  const unsupportedParticipants: string[] = [];

  for (const participantId of plan.participants) {
    const member = memberById.get(participantId);
    if (!member) continue;
    const probeResult = await probeAdapterOnce({
      adapter: member.adapter,
      drivers,
      probeCache,
      probeTimeoutMs,
    });
    const supports = evaluateAdapterImageSupport({
      adapter: member.adapter,
      drivers,
      probeResult,
    });
    if (supports) {
      supportedParticipants.push(participantId);
    } else {
      unsupportedParticipants.push(participantId);
    }
  }

  if (supportedParticipants.length === 0) {
    const alternatives = await computeAvailableWorkerAlternatives(config, '', drivers, {
      requiredCapabilities: { supportsImages: true },
      probeCache,
    });
    throw new ContractError(
      ERROR_CODES.UNSUPPORTED,
      `主流程参与席 [${unsupportedParticipants.join(', ')}] 均不满足能力要求（缺失：supportsImages），无法启动带图协作。`,
      {
        reason: 'capability_unsupported',
        details: {
          unsatisfied: ['supportsImages'],
          missingParticipants: unsupportedParticipants,
          ...(alternatives.length > 0 ? { alternatives } : {}),
        },
      },
    );
  }

  return { supportedParticipants, unsupportedParticipants };
}

/**
 * handover 目标席能力复核：
 * - 保留目标驱动可用性与 worktree 写能力强检；
 * - 不再因目标席缺少 supportsImages 拒收交接（交接启动期按实探能力剥离图片并诚实披露）。
 */
export async function assertHandoverTargetCapabilities(params: {
  readonly adapter: string;
  readonly memberId: string;
  readonly needsWorktree: boolean;
  readonly drivers: DriverRegistryPort;
}): Promise<void> {
  const { adapter, memberId, needsWorktree, drivers } = params;
  if (!drivers.hasAdapter(adapter)) {
    throw new ContractError(
      ERROR_CODES.DRIVER_UNAVAILABLE,
      `交接目标成员 ${memberId} 驱动 ${adapter} 不可用。`,
      { reason: 'driver_unavailable' },
    );
  }
  const probeRes = typeof drivers.probe === 'function' ? await drivers.probe(adapter) : undefined;
  if (typeof drivers.resolveEffectiveCapabilities === 'function') {
    const eff = drivers.resolveEffectiveCapabilities(adapter, {
      ...(probeRes ? { probeResult: probeRes } : {}),
      ...(needsWorktree ? { required: { supportsWorktree: true } } : {}),
    });
    if (!eff.ok) {
      throw new ContractError(
        eff.reason === 'driver_unavailable' ? ERROR_CODES.DRIVER_UNAVAILABLE : ERROR_CODES.UNSUPPORTED,
        `交接目标成员 ${memberId} 驱动 ${adapter} 不满足能力要求：${eff.unsatisfied.join(', ')}`,
        { reason: eff.reason ?? 'capability_unsupported' },
      );
    }
    return;
  }
  if (probeRes && !probeRes.available) {
    throw new ContractError(
      ERROR_CODES.DRIVER_UNAVAILABLE,
      `交接目标成员 ${memberId} 驱动 ${adapter} 实时探测不可用：${probeRes.reason ?? 'driver_unavailable'}`,
      { reason: probeRes.reason ?? 'driver_unavailable' },
    );
  }
}

export interface PreStartAdapterCapabilities {
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly supportsImages: boolean;
  readonly inlinePeerValid: boolean;
  readonly probeResult?: DriverProbeResult;
}

/**
 * 启动前统一实探一次驱动能力，同步服务于逐席图片投递策略与轮内 peer-mcp 有效能力复核；
 * 当驱动复探不可用时显式返回 available=false（阻断启动），绝不误作纯无图降级放行（P1-5）。
 */
export async function resolvePreStartAdapterCapabilities(params: {
  readonly req: LaunchRunRequest;
  readonly drivers?: DriverRegistryPort;
  readonly peerInline?: PeerInlineHub;
  readonly hasCandidateImages: boolean;
}): Promise<PreStartAdapterCapabilities> {
  const { req, drivers, peerInline, hasCandidateImages } = params;
  if (!drivers) {
    return { available: true, supportsImages: true, inlinePeerValid: req.inlinePeerActive === true };
  }
  const needsProbe = hasCandidateImages || req.inlinePeerActive === true;
  const probeResult = needsProbe
    ? await probeAdapterOnce({ adapter: req.adapter, drivers })
    : undefined;

  const imgAssessment = hasCandidateImages
    ? assessAdapterImageSupport({ adapter: req.adapter, drivers, probeResult })
    : {
        available: drivers.hasAdapter(req.adapter) && (!probeResult || probeResult.available),
        supportsImages: true,
        unavailableReason:
          !drivers.hasAdapter(req.adapter)
            ? 'driver_not_registered'
            : probeResult && !probeResult.available
              ? (probeResult.reason ?? 'driver_unavailable')
              : undefined,
      };
  if (!imgAssessment.available) {
    return {
      available: false,
      unavailableReason: imgAssessment.unavailableReason ?? 'driver_unavailable',
      supportsImages: false,
      inlinePeerValid: false,
      probeResult,
    };
  }
  const inlinePeerValid =
    req.inlinePeerActive === true
      ? peerInline
        ? peerInline.revalidateGrantWithProbe(req.runId, req.adapter, probeResult)
        : true
      : false;

  return {
    available: true,
    supportsImages: imgAssessment.supportsImages,
    inlinePeerValid,
    probeResult,
  };
}

/** 启动前能力复核与请求收口（从 dispatch-context.ts 迁出，同时守 P1-5 不可用阻断与容量预算）。 */
export async function applyPreStartCapabilityGate(params: {
  readonly req: LaunchRunRequest;
  readonly drivers?: DriverRegistryPort;
  readonly peerInline?: PeerInlineHub;
  readonly hasCandidateImages: boolean;
}): Promise<
  | { readonly ok: true; readonly effectiveReq: LaunchRunRequest; readonly supportsImages: boolean }
  | { readonly ok: false; readonly reason: string; readonly message: string }
> {
  const { drivers, peerInline, hasCandidateImages } = params;
  let effectiveReq = params.req;
  const capCheck = await resolvePreStartAdapterCapabilities({
    req: effectiveReq,
    drivers,
    peerInline,
    hasCandidateImages,
  });
  if (!capCheck.available) {
    const reason = capCheck.unavailableReason ?? 'driver_unavailable';
    return {
      ok: false,
      reason,
      message: `驱动 ${effectiveReq.adapter} 启动前实时探测不可用（${reason}），阻断启动。`,
    };
  }
  if (effectiveReq.inlinePeerActive === true && !capCheck.inlinePeerValid) {
    effectiveReq = {
      ...effectiveReq,
      inlinePeerActive: false,
      allowedAskTargets: [],
      mcpServers: undefined,
      peerToolApproval: undefined,
    };
  }
  if (effectiveReq.isMultiMember && hasCandidateImages && !capCheck.supportsImages) {
    effectiveReq = { ...effectiveReq, imagePaths: undefined };
  }
  if (!effectiveReq.isMultiMember && hasCandidateImages && !capCheck.supportsImages) {
    return {
      ok: false,
      reason: 'capability_unsupported',
      message: `驱动 ${effectiveReq.adapter} 当前实探不支持图片输入（supportsImages=false），拒绝启动带图单发。`,
    };
  }
  return { ok: true, effectiveReq, supportsImages: capCheck.supportsImages };
}
