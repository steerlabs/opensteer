/** How long an execution's processes get to exit after SIGTERM before SIGKILL. */
export const terminationGraceMs = 2_000;
/** How long SIGKILLed processes get to disappear before termination is unknown. */
export const killSettleMs = 3_000;
