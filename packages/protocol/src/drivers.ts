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

/** 实际投递后才允许落账的三项交付元数据候选（外加 entryPaths 增量比对快照）。 */
export interface DeliveredContextMetadata {
  readonly deliveredReplyPostIds?: readonly number[];
  readonly deliveredSourceRunId?: string;
  readonly deliveredSourceMode?: 'default' | 'changes';
  readonly deliveredEntryPaths?: readonly string[];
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
