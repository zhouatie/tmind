export interface ViewSwitchGuard {
  /** Return the latest monotonic view-switch token without mutating it. */
  current(): number;
  /** Start a new view-switch intent and return its unique monotonic token. */
  begin(): number;
  /** True iff `token` still represents the latest view-switch intent. */
  isCurrent(token: number): boolean;
  /**
   * True iff a background refresh started at `baseToken` is still safe to apply
   * to the active workflow view (no newer view switch has started and the
   * committed workflow ID still matches).
   */
  isBackgroundCurrent(
    baseToken: number,
    expectedWorkflowId: string,
    committedWorkflowId: string | null
  ): boolean;
}

export function createViewSwitchGuard(): ViewSwitchGuard {
  let seq = 0;

  return {
    current() {
      return seq;
    },
    begin() {
      seq += 1;
      return seq;
    },
    isCurrent(token: number) {
      return token === seq;
    },
    isBackgroundCurrent(
      baseToken: number,
      expectedWorkflowId: string,
      committedWorkflowId: string | null
    ) {
      return baseToken === seq && committedWorkflowId === expectedWorkflowId;
    },
  };
}

export function shouldSkipRunSwitch(
  targetRunId: string,
  activeRunId: string | null,
  loadedRunId: string | null
): boolean {
  return targetRunId === activeRunId && targetRunId === loadedRunId;
}
