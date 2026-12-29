// packages/store/src/queries-types.ts — 只读查询视图类型定义

import type {
  ActiveRunSummary,
  BlockingBlindProjection,
  CaseState,
  CaseTemplate,
  ConfigDiagnosticsSnapshot,
  ExecutionSummary,
  ExitClass,
  HermesGatewayState,
  PostKind,
  ProtocolExitEnvelope,
  RunAccess,
  RunLiveness,
  RunStatus,
  SelectedReport,
  SendState,
  StopEvidence,
} from '@ovsr/protocol';
import type { VisibilityViewer } from './visibility.ts';

export interface RequestQueryView {
  readonly requestId: string;
  readonly postId: number;
  readonly caseId: string;
  readonly segment: number;
  readonly action: string | null;
  readonly pending: boolean;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly receipt: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface RunStatusView {
  readonly runId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly memberId: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly instanceId: string;
  readonly status: RunStatus;
  readonly reason: string | null;
  readonly sendState: SendState;
  readonly turnId?: string | null;
  readonly activityText: string | null;
  readonly isUnresolvedUnknown: boolean;
  readonly stopEvidence: StopEvidence | null;
  readonly originalStatus?: string | null;
  readonly originalReason?: string | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly endedAt: string | null;
  readonly releasedAt: string | null;
  /** V6 独立 Worker 运行联读字段（仅归属 V6 Worker 行时填充）。 */
  readonly workerId?: string;
  readonly workerRevision?: number;
  readonly hidden?: boolean;
  readonly blindPending?: boolean;
  readonly visibilityReason?: string;
  readonly preview?: string | null;
  readonly reportPreview?: string | null;
  readonly reportPath?: string | null;
  readonly diffPath?: string | null;
  readonly executionSummary?: ExecutionSummary;
  readonly configDiagnostics?: ConfigDiagnosticsSnapshot;
  readonly sandbox?: string | null;
  readonly gatewayState?: HermesGatewayState | null;
  readonly liveness?: RunLiveness;
  readonly warnings?: readonly string[];
}

export type CaseExitProjection = ProtocolExitEnvelope & {
  readonly exitClass: ExitClass;
  readonly triggerRunId?: string;
};

export interface CaseStatusView {
  readonly caseId: string;
  readonly template: CaseTemplate;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly conversationId: string | null;
  readonly title: string;
  readonly state: CaseState;
  readonly reason: string | null;
  readonly revision: number;
  readonly segment: number;
  readonly waitId: string;
  readonly remainingRuns: number;
  readonly currentV: number;
  readonly currentQ: number;
  readonly activeRunCount: number;
  readonly unresolvedRunIds: readonly string[];
  readonly blindReviewPending: boolean;
  readonly blockingBlind: BlockingBlindProjection;
  readonly exit: CaseExitProjection | null;
  readonly selectedReports?: readonly SelectedReport[] | null;
  readonly activeRuns?: readonly ActiveRunSummary[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
}

export interface WorkspaceView {
  readonly id: string;
  readonly checkoutKey: string;
  readonly checkoutRoot: string;
  readonly repoKey: string;
  readonly kind: string;
  readonly baseCommit: string | null;
  readonly ownerCaseId: string | null;
  readonly writerRunId: string | null;
  readonly lifecycle: Readonly<Record<string, unknown>>;
}

export interface RunDetailView extends RunStatusView {
  readonly triggerPostId: number | null;
  readonly workspaceId: string | null;
  readonly sessionKey: string | null;
  readonly memoryKey: string | null;
  readonly turnId: string | null;
  readonly input: Readonly<Record<string, unknown>>;
  readonly execution: Readonly<Record<string, unknown>>;
  readonly binding: Readonly<Record<string, unknown>>;
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly workspace: WorkspaceView | null;
}

export interface PostView {
  readonly id: number;
  readonly caseId: string;
  readonly segment: number;
  readonly kind: PostKind;
  readonly fromMember: string | null;
  readonly toMembers: readonly string[] | null;
  readonly refPostId: number | null;
  readonly sourceRunId: string | null;
  readonly requestId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly receipt: Readonly<Record<string, unknown>> | null;
  readonly createdAt: string;
  readonly hidden?: boolean;
  readonly blindPending?: boolean;
  readonly reason?: string;
}

export interface CaseDetailView extends CaseStatusView {
  readonly brief: string;
  readonly actorSubject: string | null;
  readonly config: Readonly<Record<string, unknown>>;
  readonly members: readonly Record<string, unknown>[];
  readonly returnHolds: Readonly<Record<string, number>>;
  readonly runs: readonly RunStatusView[];
  readonly posts: readonly PostView[];
  readonly workspaces: readonly WorkspaceView[];
}

export interface CaseDetailReadOptions {
  readonly afterPostId?: number;
  readonly limit?: number;
  readonly detail?: 'compact' | 'full';
  readonly viewer?: VisibilityViewer;
}

export interface KeysetPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export interface ListRunsOptions {
  readonly caseId?: string;
  readonly status?: RunStatus;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ListCasesOptions {
  readonly projectId?: string;
  readonly state?: CaseState;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ProjectSummaryView {
  readonly projectId: string;
  readonly projectRoot: string;
  readonly caseCount: number;
  readonly activeCaseCount: number;
  readonly lastUpdatedAt: string;
}
