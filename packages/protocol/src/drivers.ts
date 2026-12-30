// packages/protocol/src/drivers.ts — 驱动能力、探测、ReviewBasis 三态、Wire UsageSummary 与 Worktree 纯类型（零 node:*、零 DOM）

export type DriverStopCapability = 'process' | 'external' | 'protocol';

export type DriverMemoryIsolation = 'none' | 'session_rules';

export type DriverMemoryScope = 'case' | null;

export type DriverRole = 'acp' | 'gpt' | 'hermes';

export const CANONICAL_DRIVER_IDS = Object.freeze([
  'agy-acp',
  'codex-gpt',
  'hermes-acp',
] as const);

export type CanonicalDriverId = (typeof CANONICAL_DRIVER_IDS)[number];

/** 三平级驱动静态/有效能力表（严禁自动降档替换）。 */
export interface DriverStaticCapabilities {
  readonly adapter: string;
  readonly role: string;
  readonly stop: DriverStopCapability | null;
  readonly inlinePeer: boolean;
  readonly resumeSession: boolean;
  readonly supportsImages: boolean;
  readonly supportsWorktree: boolean;
  readonly memoryIsolation: DriverMemoryIsolation;
  readonly defaultMemoryScope: DriverMemoryScope;
}

/** 三平级驱动静态能力基线表单一真相源（严禁跨驱动静默降档替换）。 */
export const STATIC_DRIVER_CAPABILITIES: Readonly<
  Record<CanonicalDriverId, DriverStaticCapabilities>
> = Object.freeze({
  'agy-acp': Object.freeze({
    adapter: 'agy-acp',
    role: 'acp',
    stop: 'process',
    inlinePeer: true,
    resumeSession: true,
    supportsImages: true,
    supportsWorktree: true,
    memoryIsolation: 'none',
    defaultMemoryScope: null,
  }),
  'codex-gpt': Object.freeze({
    adapter: 'codex-gpt',
    role: 'gpt',
    stop: 'external',
    inlinePeer: false,
    resumeSession: true,
    supportsImages: false,
    supportsWorktree: true,
    memoryIsolation: 'none',
    defaultMemoryScope: null,
  }),
  'hermes-acp': Object.freeze({
    adapter: 'hermes-acp',
    role: 'hermes',
    stop: 'protocol',
    inlinePeer: true,
    resumeSession: true,
    supportsImages: false,
    supportsWorktree: true,
    memoryIsolation: 'session_rules',
    defaultMemoryScope: 'case',
  }),
});

/** 驱动声明与探测时允许局部覆盖的能力切片。 */
export interface PartialDriverCapabilities {
  readonly adapter?: string;
  readonly role?: string;
  readonly stop?: DriverStopCapability | null;
  readonly inlinePeer?: boolean;
  readonly resumeSession?: boolean;
  readonly supportsImages?: boolean;
  readonly supportsWorktree?: boolean;
  readonly memoryIsolation?: DriverMemoryIsolation;
  readonly defaultMemoryScope?: DriverMemoryScope;
}

/** 派发/场景对驱动能力的需求约束。 */
export interface DriverCapabilitiesRequirement {
  readonly stop?: DriverStopCapability;
  readonly inlinePeer?: boolean;
  readonly resumeSession?: boolean;
  readonly supportsImages?: boolean;
  readonly supportsWorktree?: boolean;
  readonly memoryIsolation?: DriverMemoryIsolation;
}

/** 驱动探测归一化结果（异常一律转 available: false）。 */
export interface DriverProbeResult {
  readonly id: string;
  readonly available: boolean;
  readonly reason: string | null;
  readonly warnings: readonly string[];
  readonly capabilities: DriverStaticCapabilities;
  readonly exe?: string;
}

/** 有效能力交集与需求核验结果（候选仅供报错推荐，严禁自动替换）。 */
export interface EffectiveCapabilitiesResult {
  readonly ok: boolean;
  readonly reason?: 'capability_unsupported' | 'driver_unavailable';
  readonly capabilities: DriverStaticCapabilities;
  readonly unsatisfied: readonly string[];
  readonly warnings: readonly string[];
  readonly candidates?: readonly string[];
}

/** 图片附件规格（支持路径、绝对路径与声明 MIME）。 */
export interface ImageAttachmentSpec {
  readonly path?: string;
  readonly absPath?: string;
  readonly mimeType?: string;
  readonly assetId?: string;
}

/** 投递前图片证据（保留原始字节供 worktree/run 归档冻结）。 */
export interface BeforeImageEvidence {
  readonly assetId: string;
  readonly mimeType: 'image/png' | 'image/jpeg';
  readonly path: string;
  readonly bytes: number;
  readonly data?: Uint8Array;
}

/** 冻结归档后的前后图片证据记录。 */
export interface FrozenImageEvidence {
  readonly assetId: string;
  readonly mimeType: 'image/png' | 'image/jpeg';
  readonly path: string;
  readonly frozenPath: string;
  readonly bytes: number;
  readonly role: 'before' | 'after';
}

export type UsageSummarySource = 'acp_wire' | 'acp_wire_partial';

/** AGY 原生 Wire 用量摘要（缺失字段一律省略，绝不伪造 0）。 */
export interface UsageSummary {
  readonly source: UsageSummarySource;
  readonly inputTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly outputTokens?: number;
  readonly thoughtTokens?: number;
  readonly totalTokens?: number;
  readonly maxContextTokens?: number;
  readonly steps?: number;
  readonly cacheHitRate?: number;
  readonly firstStepCacheHitRate?: number;
  readonly cacheDropCount?: number;
}

/** 跨范围 rename/copy 裁剪缺口披露项。 */
export interface WorktreeScopeGap {
  readonly kind: 'rename' | 'copy';
  readonly oldPath: string;
  readonly newPath: string;
  readonly oldInScope: boolean;
  readonly newInScope: boolean;
  readonly direction: 'out_to_in' | 'in_to_out';
  readonly reason: string;
}

/** 归档的新增普通文件条目（bytes 为原始文件长度）。 */
export interface WorktreeAddedFileEntry {
  readonly path: string;
  readonly frozenPath: string;
  readonly truncated: boolean;
  readonly bytes: number;
}

/** runs/<runId>/files.json 结构。 */
export interface WorktreeFilesManifest {
  readonly changed: readonly string[];
  readonly added: readonly string[];
  readonly deleted: readonly string[];
  readonly outOfScope: readonly string[];
  readonly addedFiles: readonly WorktreeAddedFileEntry[];
  readonly scope?: readonly string[];
  readonly scopeGaps?: readonly WorktreeScopeGap[];
  readonly diffTruncated?: boolean;
  readonly diffMaxBytes?: number;
}

/** Worktree 创建或原树重挂元数据。 */
export interface WorktreeAttachment {
  readonly attached: true;
  readonly preverified?: boolean;
  readonly kind: 'worktree' | 'direct';
  readonly worktreePath: string;
  readonly worktreeCwd: string;
  readonly cwdRel: string;
  readonly checkoutRoot: string;
  readonly checkoutKey: string;
  readonly repoKey: string;
  readonly sourceCheckoutRoot?: string;
  readonly scope: readonly string[];
  readonly dirtyScopedFiles: readonly string[];
  readonly baseline: { readonly commitRef: string | null };
}

/** ReviewBasis 精确三态（live / frozen / unavailable）。 */
export type ReviewBasis =
  | {
      readonly kind: 'live';
      readonly workspaceId?: string;
      readonly scope?: readonly string[];
      readonly note?: string;
    }
  | {
      readonly kind: 'frozen';
      readonly filesPath: string;
      readonly diffPath: string;
      readonly hasChanges: boolean;
      readonly changedCount: number;
      readonly addedCount: number;
      readonly deletedCount: number;
      readonly truncated?: boolean;
      readonly scopeGapsCount?: number;
      readonly outOfScopeCount?: number;
      readonly comparedToRunId?: string;
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: string;
    };

/** Worktree 冻结交付结果。 */
export interface WorktreeFreezeResult {
  readonly runId: string;
  readonly runDir: string;
  readonly filesPath: string;
  readonly diffPath: string;
  readonly reportPath?: string;
  readonly manifest: WorktreeFilesManifest;
  readonly beforeImages: readonly FrozenImageEvidence[];
  readonly afterImages: readonly FrozenImageEvidence[];
  readonly reviewBasis: ReviewBasis;
}

/** 实际投递后才允许落账的交付元数据候选（回复/协调者指令/跨案来源键/单来源/入口路径/协作者白名单指引/未附图片说明）。 */
export interface DeliveredContextMetadata {
  readonly deliveredReplyPostIds?: readonly number[];
  readonly deliveredDirectivePostIds?: readonly number[];
  readonly deliveredSourceKeys?: readonly string[];
  readonly deliveredSourceRunId?: string;
  readonly deliveredSourceMode?: 'default' | 'changes';
  readonly deliveredEntryPaths?: readonly string[];
  readonly deliveredPeerGuide?: boolean;
  readonly deliveredImagePaths?: readonly string[];
  readonly deliveredImageKeys?: readonly string[];
  readonly deliveredOmittedImagePaths?: readonly string[];
}

/** ACP 会话配置请求与真实观察值快照（严禁伪造已生效配置）。 */
export interface AcpConfigSnapshot {
  readonly requested: Readonly<Record<string, string | null | undefined>>;
  readonly observed: Readonly<Record<string, string | null | undefined>>;
}

/** 权限请求窄放行规则（仅限有效注入且严格匹配的 ovsr-peer/ask_peer）。 */
export interface PeerToolApprovalRule {
  readonly serverName: string;
  readonly toolName: string;
  readonly expectedArgs?: Readonly<Record<string, unknown>>;
  readonly allowedTargets?: readonly string[];
}

export type SourceContextMode = 'case' | 'changes' | 'default';

/**
 * 静态能力 × 实探能力切片求交集并输出告警（单一真相源，供 @ovsr/protocol 与 @ovsr/drivers 共用）：
 * - 布尔能力只允许收窄（static && probed），探测企图放宽时保持 false 并记录 warning；
 * - stop 冲突取 null；
 * - memoryIsolation 冲突取 'none'（并同步将 defaultMemoryScope 置 null）。
 */
export function narrowDriverCapabilitiesWithWarnings(
  staticCaps: DriverStaticCapabilities,
  probedCaps?: Partial<DriverStaticCapabilities>,
): { readonly capabilities: DriverStaticCapabilities; readonly warnings: readonly string[] } {
  if (!probedCaps) {
    return { capabilities: staticCaps, warnings: [] };
  }

  const warnings: string[] = [];

  const narrowBool = (
    key: 'inlinePeer' | 'resumeSession' | 'supportsImages' | 'supportsWorktree',
  ): boolean => {
    const sVal = Boolean(staticCaps[key]);
    const pVal = probedCaps[key];
    if (pVal === undefined) return sVal;
    if (!sVal && pVal) {
      warnings.push(`capability_${key}_widening_ignored`);
      return false;
    }
    if (sVal && !pVal) {
      warnings.push(`capability_${key}_narrowed`);
      return false;
    }
    return sVal && pVal;
  };

  let stop = staticCaps.stop;
  if (probedCaps.stop !== undefined && probedCaps.stop !== staticCaps.stop) {
    stop = null;
    warnings.push(
      `capability_stop_conflict:${String(staticCaps.stop)}!=${String(probedCaps.stop)}`,
    );
  }

  let memoryIsolation = staticCaps.memoryIsolation;
  if (
    probedCaps.memoryIsolation !== undefined &&
    probedCaps.memoryIsolation !== staticCaps.memoryIsolation
  ) {
    memoryIsolation = 'none';
    warnings.push(
      `capability_memoryIsolation_conflict:${staticCaps.memoryIsolation}!=${probedCaps.memoryIsolation}`,
    );
  }

  let defaultMemoryScope = staticCaps.defaultMemoryScope;
  if (memoryIsolation === 'none') {
    defaultMemoryScope = null;
  } else if (
    probedCaps.defaultMemoryScope !== undefined &&
    probedCaps.defaultMemoryScope !== staticCaps.defaultMemoryScope
  ) {
    defaultMemoryScope = null;
    warnings.push('capability_defaultMemoryScope_conflict');
  }

  const capabilities: DriverStaticCapabilities = Object.freeze({
    adapter: staticCaps.adapter,
    role: staticCaps.role,
    stop,
    inlinePeer: narrowBool('inlinePeer'),
    resumeSession: narrowBool('resumeSession'),
    supportsImages: narrowBool('supportsImages'),
    supportsWorktree: narrowBool('supportsWorktree'),
    memoryIsolation,
    defaultMemoryScope,
  });

  return { capabilities, warnings };
}

/** 静态能力 × 实探能力切片求交集（纯函数，只收窄不放宽，直接复用单一真相源）。 */
export function narrowDriverCapabilities(
  staticCaps: DriverStaticCapabilities,
  probedCaps?: Partial<DriverStaticCapabilities>,
): DriverStaticCapabilities {
  return narrowDriverCapabilitiesWithWarnings(staticCaps, probedCaps).capabilities;
}

/**
 * 校验有效驱动能力是否满足全部 6 项需求约束，返回不满足的能力名列表（空数组表示全部满足）。
 * 供 @ovsr/protocol 与 @ovsr/drivers 共用，杜绝两套能力校验规则漂移。
 */
export function checkDriverCapabilityRequirements(
  caps: DriverStaticCapabilities,
  required?: DriverCapabilitiesRequirement,
): string[] {
  if (!required) return [];
  const unsatisfied: string[] = [];
  if (required.inlinePeer === true && !caps.inlinePeer) {
    unsatisfied.push('inlinePeer');
  }
  if (required.resumeSession === true && !caps.resumeSession) {
    unsatisfied.push('resumeSession');
  }
  if (required.supportsImages === true && !caps.supportsImages) {
    unsatisfied.push('supportsImages');
  }
  if (required.supportsWorktree === true && !caps.supportsWorktree) {
    unsatisfied.push('supportsWorktree');
  }
  if (required.stop !== undefined && caps.stop !== required.stop) {
    unsatisfied.push(`stop:${required.stop}`);
  }
  if (
    required.memoryIsolation !== undefined &&
    caps.memoryIsolation !== required.memoryIsolation
  ) {
    unsatisfied.push(`memoryIsolation:${required.memoryIsolation}`);
  }
  return unsatisfied;
}
