// packages/drivers/src/fake-driver.ts — 高可控 FakeDriver（支持 single 闭环与全部事故接缝注入）

import type {
  DriverCapabilitiesPort,
  DriverRunOutcomePort,
  DriverStartContextPort,
  DriverStopCapability,
  PartialDriverCapabilities,
  ParsedOvsrAction,
  StopEvidence,
  TerminalRunStatus,
} from '@ovsr/protocol';
import type { DriverAdapter, DriverRunHandle } from './types.ts';

export interface FakeRunScript {
  readonly stopCapability?: DriverStopCapability;
  readonly startError?: Error | string;
  readonly returnInvalidHandle?: boolean;
  readonly preStartBlocked?: boolean;
  readonly beforeSendPatch?: {
    readonly binding?: Readonly<Record<string, unknown>>;
    readonly turnId?: string;
    readonly sessionKey?: string;
    readonly memoryKey?: string;
  };
  readonly startedPatch?: {
    readonly activityText?: string;
    readonly execution?: Readonly<Record<string, unknown>>;
    readonly binding?: Readonly<Record<string, unknown>>;
    readonly turnId?: string;
  };
  readonly autoSettle?: boolean;
  readonly settleDelayMs?: number;
  readonly outcome?: DriverRunOutcomePort;
  readonly stopEvidence?: StopEvidence | null;
  readonly endTurnReceived?: boolean;
  readonly onStop?: (cause: string, controller: FakeRunController) => Promise<StopEvidence | null> | StopEvidence | null;
}

export interface FakeDriverOptions {
  readonly id?: string;
  readonly label?: string;
  readonly capabilities?: DriverCapabilitiesPort & PartialDriverCapabilities;
  readonly defaultScript?: FakeRunScript;
  readonly onStart?: (
    controller: FakeRunController,
    context: DriverStartContextPort,
  ) => Promise<void> | void;
}

export class FakeRunController {
  readonly context: DriverStartContextPort;
  readonly capabilities: DriverCapabilitiesPort;
  #endTurnReceived = false;
  #settled = false;
  #stopCalls: string[] = [];
  #stopEvidence: StopEvidence | null | undefined;
  #customOnStop?: FakeRunScript['onStop'];
  #resolveWait!: (outcome: DriverRunOutcomePort) => void;
  readonly waitPromise: Promise<DriverRunOutcomePort>;

  constructor(
    context: DriverStartContextPort,
    capabilities: DriverCapabilitiesPort,
    script?: FakeRunScript,
  ) {
    this.context = context;
    this.capabilities = capabilities;
    this.#stopEvidence = script?.stopEvidence;
    this.#customOnStop = script?.onStop;
    if (script?.endTurnReceived === true) {
      this.#endTurnReceived = true;
    }
    this.waitPromise = new Promise<DriverRunOutcomePort>((resolve) => {
      this.#resolveWait = resolve;
    });
  }

  get runId(): string {
    return this.context.runId;
  }

  get endTurnReceived(): boolean {
    return this.#endTurnReceived;
  }

  get settled(): boolean {
    return this.#settled;
  }

  get stopCalls(): readonly string[] {
    return this.#stopCalls;
  }

  async triggerBeforeSend(patch?: {
    readonly binding?: Readonly<Record<string, unknown>>;
    readonly turnId?: string;
    readonly sessionKey?: string;
    readonly memoryKey?: string;
  }): Promise<void> {
    await this.context.hooks?.onBeforeSend?.(patch);
  }

  async triggerStarted(patch?: {
    readonly activityText?: string;
    readonly execution?: Readonly<Record<string, unknown>>;
    readonly binding?: Readonly<Record<string, unknown>>;
    readonly turnId?: string;
  }): Promise<void> {
    await this.context.hooks?.onStarted?.(patch);
  }

  markEndTurnReceived(): void {
    this.#endTurnReceived = true;
  }

  setStopEvidence(evidence: StopEvidence | null): void {
    this.#stopEvidence = evidence;
  }

  complete(
    opts: {
      readonly summary?: string;
      readonly reportText?: string;
      readonly reason?: string;
      readonly ovsrAction?: ParsedOvsrAction | null;
      readonly bindingPatch?: Readonly<Record<string, unknown>>;
      readonly executionPatch?: Readonly<Record<string, unknown>>;
    } = {},
  ): void {
    this.#endTurnReceived = true;
    this.settle({
      status: 'completed',
      summary: opts.summary ?? 'fake completed',
      reportText: opts.reportText ?? opts.summary ?? 'fake completed report',
      reason: opts.reason,
      ovsrAction: opts.ovsrAction,
      endTurnReceived: true,
      bindingPatch: opts.bindingPatch,
      executionPatch: opts.executionPatch,
    });
  }

  block(
    reason = 'blocked',
    opts: {
      readonly summary?: string;
      readonly preStartBlocked?: boolean;
      readonly stopEvidence?: StopEvidence | null;
    } = {},
  ): void {
    this.settle({
      status: 'blocked',
      reason,
      summary: opts.summary,
      preStartBlocked: opts.preStartBlocked,
      stopEvidence: opts.stopEvidence,
    });
  }

  fail(
    reason = 'failed',
    opts: {
      readonly summary?: string;
      readonly stopEvidence?: StopEvidence | null;
    } = {},
  ): void {
    this.settle({
      status: 'failed',
      reason,
      summary: opts.summary,
      stopEvidence: opts.stopEvidence,
    });
  }

  cancel(
    reason = 'cancelled',
    opts: {
      readonly summary?: string;
      readonly stopEvidence?: StopEvidence | null;
    } = {},
  ): void {
    this.settle({
      status: 'cancelled',
      reason,
      summary: opts.summary,
      stopEvidence: opts.stopEvidence ?? this.#stopEvidence ?? null,
    });
  }

  settle(outcome: DriverRunOutcomePort): void {
    if (this.#settled) return;
    this.#settled = true;
    if (outcome.endTurnReceived === true) {
      this.#endTurnReceived = true;
    }
    this.#resolveWait(outcome);
  }

  async handleStop(cause: string): Promise<StopEvidence | null> {
    this.#stopCalls.push(cause);
    if (this.#customOnStop) {
      return await this.#customOnStop(cause, this);
    }
    if (this.capabilities.stop === 'external') {
      // external 驱动无法验证进程停稳，不伪造取消成功
      return this.#stopEvidence ?? null;
    }
    if (this.#endTurnReceived) {
      const evidence: StopEvidence = this.#stopEvidence ?? {
        protocolStop: null,
        forced: false,
        killExit: null,
        exitSeen: true,
        closeSeen: true,
        residualRisk: null,
      };
      return evidence;
    }
    const evidence: StopEvidence = this.#stopEvidence ?? {
      protocolStop: this.capabilities.stop === 'protocol' ? true : null,
      forced: false,
      killExit: null,
      exitSeen: true,
      closeSeen: true,
      residualRisk: null,
    };
    this.cancel('cancelled_by_stop', { stopEvidence: evidence });
    return evidence;
  }

  toHandle(): DriverRunHandle {
    const self = this;
    return {
      runId: this.runId,
      capabilities: this.capabilities,
      get endTurnReceived(): boolean {
        return self.#endTurnReceived;
      },
      stop(cause: string): Promise<StopEvidence | null> {
        return self.handleStop(cause);
      },
      wait(): Promise<DriverRunOutcomePort> {
        return self.waitPromise;
      },
    };
  }
}

export class FakeDriver implements DriverAdapter {
  readonly id: string;
  readonly label: string;
  readonly transport = 'fake' as const;
  readonly implemented = true;
  readonly capabilities: DriverCapabilitiesPort & PartialDriverCapabilities;
  readonly #defaultScript: FakeRunScript;
  readonly #onStart?: FakeDriverOptions['onStart'];
  readonly #scriptQueue: FakeRunScript[] = [];
  readonly #controllers = new Map<string, FakeRunController>();
  readonly #startedHistory: FakeRunController[] = [];
  readonly #startWaiters: Array<(ctrl: FakeRunController) => void> = [];
  #disposed = false;

  constructor(options: FakeDriverOptions = {}) {
    this.id = options.id ?? 'fake';
    this.label = options.label ?? 'Fake Driver';
    this.capabilities = options.capabilities ?? { stop: 'process' };
    this.#defaultScript = options.defaultScript ?? {
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'fake driver completed',
        reportText: 'fake driver completed report',
        endTurnReceived: true,
      },
    };
    this.#onStart = options.onStart;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  get startedRuns(): readonly FakeRunController[] {
    return this.#startedHistory;
  }

  enqueueScript(script: FakeRunScript): this {
    this.#scriptQueue.push(script);
    return this;
  }

  getController(runId: string): FakeRunController | undefined {
    return this.#controllers.get(runId);
  }

  waitForNextStart(timeoutMs = 5_000): Promise<FakeRunController> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`等待 FakeDriver start 超时（${timeoutMs}ms）。`));
      }, timeoutMs);
      this.#startWaiters.push((ctrl) => {
        clearTimeout(timer);
        resolve(ctrl);
      });
    });
  }

  async start(context: DriverStartContextPort): Promise<DriverRunHandle> {
    const script = this.#scriptQueue.shift() ?? this.#defaultScript;

    if (script.startError) {
      throw typeof script.startError === 'string'
        ? new Error(script.startError)
        : script.startError;
    }

    if (script.returnInvalidHandle) {
      return null as unknown as DriverRunHandle;
    }

    const caps: DriverCapabilitiesPort = script.stopCapability
      ? { stop: script.stopCapability }
      : this.capabilities;

    const controller = new FakeRunController(context, caps, script);
    this.#controllers.set(context.runId, controller);
    this.#startedHistory.push(controller);

    const waiter = this.#startWaiters.shift();
    if (waiter) {
      waiter(controller);
    }

    if (script.preStartBlocked) {
      // 明确未投递：不调用 onBeforeSend（保持 send_state='none'），直接结为 preStartBlocked
      controller.block(script.outcome?.reason ?? 'pre_start_blocked', {
        summary: script.outcome?.summary ?? 'blocked before send',
        preStartBlocked: true,
      });
      return controller.toHandle();
    }

    if (this.#onStart) {
      await this.#onStart(controller, context);
      return controller.toHandle();
    }

    if (script.autoSettle !== false) {
      const execute = async () => {
        try {
          await controller.triggerBeforeSend(script.beforeSendPatch);
          await controller.triggerStarted(script.startedPatch);
        } catch {
          controller.cancel('cancelled_before_send');
          return;
        }
        const finish = () => {
          const outcome: DriverRunOutcomePort = script.outcome ?? {
            status: 'completed' satisfies TerminalRunStatus,
            summary: 'fake completed',
            reportText: 'fake completed report',
            endTurnReceived: true,
          };
          controller.settle(outcome);
        };
        if (script.settleDelayMs && script.settleDelayMs > 0) {
          const timer = setTimeout(finish, script.settleDelayMs);
          timer.unref?.();
        } else {
          queueMicrotask(finish);
        }
      };
      void execute();
    } else {
      // 非自动结算模式：若配置了 beforeSendPatch/startedPatch，可按调用方手动触发，
      // 但若未提供 onStart 且指定了 autoSettle: false，先自动推进到 started 让 Run 进入 running 态
      await controller.triggerBeforeSend(script.beforeSendPatch);
      await controller.triggerStarted(script.startedPatch);
    }

    return controller.toHandle();
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
  }
}

export function createFakeDriver(options?: FakeDriverOptions): FakeDriver {
  return new FakeDriver(options);
}
