// packages/protocol/src/case-plan-types.ts — 4 模板 CasePlan 常量与封闭类型定义（零 node:*、零 DOM）

import type { CaseTemplate, RunAccess } from './domain.ts';
import type { WorkspaceDispatchMode } from './intent.ts';
import type { NormalizedCaseSourceInput, RawCaseSourceInput } from './sources.ts';
import type { CaseRetention } from './turn-spec-types.ts';
import type { EphemeralTriState } from './ui.ts';
import type { CanAskSpec, V6SeatKind } from './v6-types.ts';

export const PROTOCOL_VERSION = 1 as const;

export const START_MODES = Object.freeze(['sequential', 'blind_parallel'] as const);
export type StartMode = (typeof START_MODES)[number];

export const PEER_MODES = Object.freeze(['inline', 'end_turn'] as const);
export type PeerMode = (typeof PEER_MODES)[number];

export const SALON_END_MODES = Object.freeze(['unanimous', 'explicit'] as const);
export type SalonEndMode = (typeof SALON_END_MODES)[number];

export const MEMBER_ROLES = Object.freeze([
  'worker',
  'advisor',
  'author',
  'reviewer',
  'peer',
  'expert',
] as const);
export type MemberRole = (typeof MEMBER_ROLES)[number];

export interface TemplateDefaultSpec {
  readonly minMembers: number;
  readonly maxMembers: number;
  readonly maxRuns: number;
  readonly startMode: StartMode;
  readonly independentReview: boolean;
  readonly peerMode: PeerMode;
}

export const TEMPLATE_DEFAULTS: Readonly<Record<CaseTemplate, TemplateDefaultSpec>> = Object.freeze({
  single: { minMembers: 1, maxMembers: 1, maxRuns: 1, startMode: 'sequential', independentReview: false, peerMode: 'end_turn' },
  consult: { minMembers: 1, maxMembers: 8, maxRuns: 8, startMode: 'blind_parallel', independentReview: false, peerMode: 'inline' },
  review_loop: { minMembers: 2, maxMembers: 8, maxRuns: 12, startMode: 'sequential', independentReview: true, peerMode: 'inline' },
  salon: { minMembers: 2, maxMembers: 8, maxRuns: 12, startMode: 'blind_parallel', independentReview: false, peerMode: 'inline' },
});

export const ALLOWED_CASE_START_KEYS: ReadonlySet<string> = new Set([
  'action', 'requestId', 'template', 'brief', 'title', 'purpose', 'projectId', 'projectPath', 'cwd',
  'workspacePath', 'targetPath', 'members', 'config', 'protocolVersion', 'retention', 'maxRuns',
  'maxReworks', 'startMode', 'independentReview', 'peerMode', 'salonEnd', 'maxRounds', 'workspace',
  'isolation', 'scope', 'entryPaths', 'imagePaths', 'sourceRunId', 'sourceMode', 'sources',
  'ephemeral', 'ephemeralTriState', 'codexDefaultEphemeral', 'threadId', 'actorSubject',
  'conversationId',
]);

export const ALLOWED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'protocolVersion', 'retention', 'maxRuns', 'maxReworks', 'startMode', 'independentReview',
  'peerMode', 'salonEnd', 'maxRounds', 'codexDefaultEphemeral', 'scope', 'entryPaths', 'imagePaths',
  'sourceRunId', 'sourceMode', 'sources', 'workspace', 'isolation',
]);

export const ALLOWED_MEMBER_KEYS: ReadonlySet<string> = new Set([
  'id', 'alias', 'role', 'profile', 'workerId', 'adapter', 'purpose', 'access', 'inlinePeer',
  'canAsk', 'canHandover', 'model', 'thoughtLevel', 'mode', 'ephemeral', 'ephemeralTriState',
  'threadId', 'resumeSessionId', 'sessionId', 'keepSessionDir', 'sessionKey', 'memoryKey', 'memoryScope', 'hermesHome',
]);

export interface RawCaseMemberInput {
  readonly id?: string;
  readonly alias?: string;
  readonly role?: string;
  readonly profile?: string;
  readonly workerId?: string;
  readonly adapter?: string;
  readonly purpose?: string;
  readonly access?: RunAccess;
  readonly inlinePeer?: boolean;
  readonly canAsk?: boolean | readonly string[];
  readonly canHandover?: boolean | readonly string[];
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string;
  readonly ephemeral?: boolean;
  readonly ephemeralTriState?: EphemeralTriState;
  readonly threadId?: string;
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
}

export interface CompiledCaseMember {
  readonly id: string;
  readonly alias?: string;
  readonly role: MemberRole;
  readonly profile: string;
  readonly workerId: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly inlinePeer: boolean;
  readonly canAsk: readonly string[];
  readonly canHandover: readonly string[];
  readonly ephemeralTriState: EphemeralTriState;
  /** V6 持久化席位元数据（仅内部还原承载，不扩大公开 RawCaseMemberInput 白名单）。 */
  readonly seatKind?: V6SeatKind;
  readonly slotIndex?: number;
  readonly workerInstanceId?: string;
  readonly canAskSpec?: CanAskSpec;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string;
  readonly threadId?: string;
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
}

export interface RawCasePlanInput {
  readonly template: CaseTemplate;
  readonly brief?: string;
  readonly title?: string;
  readonly purpose?: string;
  readonly projectId?: string;
  readonly projectPath?: string;
  readonly cwd?: string;
  readonly workspacePath?: string;
  readonly targetPath?: string;
  readonly members: readonly RawCaseMemberInput[];
  readonly config?: Readonly<Record<string, unknown>>;
  readonly protocolVersion?: number | null;
  readonly retention?: CaseRetention;
  readonly maxRuns?: number;
  readonly maxReworks?: number;
  readonly startMode?: StartMode;
  readonly independentReview?: boolean;
  readonly peerMode?: PeerMode;
  readonly salonEnd?: SalonEndMode;
  readonly maxRounds?: number | null;
  readonly workspace?: {
    readonly mode?: WorkspaceDispatchMode;
    readonly workspaceId?: string;
    readonly scope?: readonly string[];
  };
  readonly isolation?: 'direct' | 'worktree';
  readonly scope?: readonly string[];
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly sources?: readonly RawCaseSourceInput[];
  readonly ephemeral?: boolean;
  readonly ephemeralTriState?: EphemeralTriState;
  readonly codexDefaultEphemeral?: boolean;
  readonly threadId?: string;
  readonly actorSubject?: string;
  readonly conversationId?: string;
}

export interface CompiledCasePlan {
  readonly protocolVersion: number;
  readonly template: CaseTemplate;
  readonly brief: string;
  readonly title: string;
  readonly members: readonly CompiledCaseMember[];
  readonly memberIds: readonly string[];
  readonly retention?: CaseRetention;
  readonly maxRuns: number;
  readonly maxReworks: number;
  readonly startMode: StartMode;
  readonly independentReview: boolean;
  readonly peerMode: PeerMode;
  readonly salonEnd?: SalonEndMode;
  readonly maxRounds?: number | null;
  readonly codexDefaultEphemeral: boolean;
  readonly ephemeralTriState?: EphemeralTriState;
  readonly threadId?: string;
  readonly workspaceMode: WorkspaceDispatchMode;
  readonly workspaceId?: string;
  readonly scope?: readonly string[];
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly sources?: readonly NormalizedCaseSourceInput[];
  readonly producers: readonly string[];
  readonly reviewers: readonly string[];
  readonly advisors: readonly string[];
  readonly participants: readonly string[];
  readonly leadMemberId?: string;
  readonly legacyPauseAfterRework: boolean;
  readonly diagnostics: readonly string[];
  readonly canonicalIntent: string;
}
