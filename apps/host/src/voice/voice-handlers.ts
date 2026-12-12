import { setTimeout as delay } from "node:timers/promises";
import {
  OpensteerError,
  runnerAgentToolsFailure,
  voiceModelSelection,
  voiceAccountReady,
  type EnvironmentId,
  type HarnessInstanceId,
  type MessageOrigin,
  type UserId,
} from "@opensteer/core";
import type { OpensteerStore } from "@opensteer/database";
import type { RealtimeHub, RunnerRegistry } from "@opensteer/orchestration";
import {
  rpcSuccess,
  VoiceRefusalReasonSchema,
  type HostApiHandlers,
  type HostApiServerContext,
  type RunnerVoiceCommand,
} from "@opensteer/protocol";
import type { ThreadService } from "../threads/thread-service.js";

/** Bound the wait for the previous call to stop or a reply between calls to finish. */
const voiceThreadWaitMs = 10_000;
const voiceThreadRetryMs = 150;
const ended = () =>
  new OpensteerError({
    code: "conflict",
    reason: "voice-ended",
    message: "This voice call has ended.",
  });
const unavailable = () =>
  new OpensteerError({
    code: "forbidden",
    reason: "voice-account-unavailable",
    message: "Voice requires a ready AI account with audio support on this computer.",
  });
export function createVoiceHandlers(dependencies: {
  readonly store: Pick<
    OpensteerStore,
    | "environmentIsAvailableToUser"
    | "listAgentHarnessInstancesForUser"
    | "getHarnessCatalog"
    | "getThreadForOwner"
    | "openVoiceThread"
    | "startVoiceCall"
    | "resolveVoiceCall"
    | "stopVoiceCall"
  >;
  readonly runners: Pick<
    RunnerRegistry,
    "voice" | "identityForEnvironment" | "canRunHarness" | "takesNewRuns"
  >;
  readonly realtime?: Pick<RealtimeHub, "legacyVoice">;
  readonly threads: Pick<ThreadService, "configure">;
}): Pick<
  HostApiHandlers,
  "voice.open" | "voice.start" | "voice.renew" | "voice.say" | "voice.context" | "voice.stop"
> {
  const owner = (context: HostApiServerContext) => {
    const id = context.session?.user.id;
    if (!id)
      throw new OpensteerError({
        code: "unauthorized",
        message: "Sign in to use voice.",
      });
    return id;
  };
  const stop = async (sessionId: string, context: HostApiServerContext) => {
    await dependencies.store.stopVoiceCall(owner(context), sessionId);
  };
  const callFor = async (sessionId: string, context: HostApiServerContext) => {
    const call = await dependencies.store.resolveVoiceCall(owner(context), sessionId);
    if (
      !call ||
      call.threadStatus === "archived" ||
      !["queued", "starting", "running", "waiting"].includes(call.status)
    )
      throw ended();
    return call;
  };
  const relay = async (
    sessionId: string,
    context: HostApiServerContext,
    command:
      | Omit<
          Extract<
            RunnerVoiceCommand,
            {
              action: "renew";
            }
          >,
          "runId" | "sessionId"
        >
      | {
          action: "say";
          id: string;
          text: string;
        }
      | {
          action: "context";
          view: Extract<
            RunnerVoiceCommand,
            {
              action: "context";
            }
          >["view"];
        },
  ) => {
    const call = await callFor(sessionId, context);
    const result = await dependencies.runners.voice(
      call.environmentId,
      owner(context),
      {
        ...command,
        sessionId,
        runId: call.runId,
      },
      context.signal,
    );
    if (!result.ok)
      throw new OpensteerError({
        code: "conflict",
        reason: result.reason,
        message: result.message,
      });
    return rpcSuccess({});
  };
  const usableCatalog = async (
    ownerId: UserId,
    input: {
      environmentId: EnvironmentId;
      harnessInstanceId: HarnessInstanceId;
    },
  ) => {
    if (!(await dependencies.store.environmentIsAvailableToUser(input.environmentId, ownerId)))
      return null;
    const [profile] = await dependencies.store.listAgentHarnessInstancesForUser(ownerId, {
      id: input.harnessInstanceId,
      limit: 1,
    });
    if (
      !profile ||
      profile.id !== input.harnessInstanceId ||
      profile.environmentId !== input.environmentId ||
      !profile.enabled ||
      profile.removedAt
    )
      return null;
    const catalog = await dependencies.store.getHarnessCatalog(
      input.environmentId,
      input.harnessInstanceId,
    );
    const runner = dependencies.runners.identityForEnvironment(input.environmentId);
    if (
      !catalog ||
      catalog.driverKind !== profile.driverKind ||
      !runner ||
      !runner.capabilities.includes("voice-run-v1") ||
      runnerAgentToolsFailure(runner.capabilities) ||
      !dependencies.runners.takesNewRuns(input.environmentId) ||
      !dependencies.runners.canRunHarness(input.environmentId, profile.driverKind)
    )
      return null;
    const driver = runner.modules.agents?.harnessDrivers.find(
      (entry) => entry.driverKind === profile.driverKind,
    );
    if (!driver || driver.readiness === "unavailable" || !voiceAccountReady(catalog, driver))
      return null;
    return { catalog, execution: { accessModes: driver.accessModes, models: catalog.models } };
  };
  const requireAccount = async (
    ownerId: UserId,
    input: {
      environmentId: EnvironmentId;
      harnessInstanceId: HarnessInstanceId;
    },
  ) => {
    const catalog = await usableCatalog(ownerId, input);
    if (!catalog) throw unavailable();
    return catalog;
  };
  /** The store interrupts an older call. Other turns retain their place until they finish. */
  const admit = async (
    ownerId: UserId,
    execution: Awaited<ReturnType<typeof requireAccount>>["execution"],
    input: {
      sessionId: string;
      environmentId: EnvironmentId;
      harnessInstanceId: HarnessInstanceId;
      origin?: MessageOrigin | undefined;
    },
    context: HostApiServerContext,
  ) => {
    const deadline = Date.now() + voiceThreadWaitMs;
    for (;;) {
      const call = await dependencies.store.startVoiceCall({
        ownerId,
        execution,
        sessionId: input.sessionId,
        environmentId: input.environmentId,
        harnessInstanceId: input.harnessInstanceId,
        ...(input.origin ? { origin: input.origin } : {}),
      });
      if (!call.busy) return call;
      if (Date.now() >= deadline)
        throw new OpensteerError({
          code: "conflict",
          reason: "voice-busy",
          message: "Opensteer is still finishing the previous turn. Try again shortly.",
        });
      await delay(voiceThreadRetryMs, undefined, {
        signal: context.signal,
      });
    }
  };
  return {
    "voice.open": async (input, context) => {
      const ownerId = owner(context);
      const { catalog, execution } = await requireAccount(ownerId, input);
      const opened = await dependencies.store.openVoiceThread({
        ownerId,
        execution,
        ...(input.replaceThreadId ? { replaceThreadId: input.replaceThreadId } : {}),
        environmentId: input.environmentId,
        harnessInstanceId: input.harnessInstanceId,
        ...(input.accessMode
          ? {
              accessMode: input.accessMode,
            }
          : {}),
      });
      if (
        opened.harnessInstanceId === input.harnessInstanceId ||
        (await usableCatalog(ownerId, opened))
      )
        return rpcSuccess(opened);
      if (opened.environmentId !== input.environmentId) throw unavailable();
      // Its account is gone. A Thread can't change computer, but it can change account here.
      const thread = await dependencies.store.getThreadForOwner(opened.threadId, ownerId);
      const modelSelection = voiceModelSelection(catalog);
      if (!thread || !modelSelection) throw unavailable();
      await dependencies.threads.configure(
        {
          kind: "person",
          userId: ownerId,
        },
        {
          continuation: {
            expectedProviderSessionId: thread.providerSessionId,
          },
          harnessInstanceId: input.harnessInstanceId,
          idempotencyKey: `voice-move:${thread.providerSessionId ?? thread.id}:${input.harnessInstanceId}`,
          modelSelection,
          threadId: thread.id,
          type: "thread.execution.update",
        },
      );
      return rpcSuccess({
        ...opened,
        harnessInstanceId: input.harnessInstanceId,
      });
    },
    "voice.start": async (input, context) => {
      const ownerId = owner(context);
      const { execution } = await requireAccount(ownerId, input);
      const call = await admit(ownerId, execution, input, context);
      try {
        if (
          call.threadStatus === "archived" ||
          !["queued", "starting", "running", "waiting"].includes(call.status)
        )
          throw ended();
        const result = await dependencies.runners.voice(
          call.environmentId,
          ownerId,
          {
            action: "start",
            sessionId: input.sessionId,
            runId: call.runId,
            offer: input.offer,
          },
          context.signal,
        );
        if (!result.ok)
          throw new OpensteerError({
            code: "conflict",
            reason: result.reason,
            message: "The computer could not start this voice call.",
          });
        if (!result.answer)
          throw new OpensteerError({
            code: "conflict",
            reason: "voice-ended",
            message: "The engine returned no voice answer.",
          });
        if (!input.workspace && context.session)
          dependencies.realtime?.legacyVoice(ownerId, context.session.id, call.runId);
        return rpcSuccess({
          answer: result.answer,
          threadId: call.threadId,
          runId: call.runId,
        });
      } catch (error) {
        const reason = VoiceRefusalReasonSchema.safeParse(
          error instanceof OpensteerError ? error.reason : undefined,
        );
        await stop(input.sessionId, context);
        throw new OpensteerError({
          code: "conflict",
          // A relay timeout or a lost Runner says nothing about the account's voice entitlement.
          reason: reason.success ? reason.data : "voice-ended",
          message: "The voice call could not start.",
        });
      }
    },
    "voice.renew": (input, context) =>
      relay(input.sessionId, context, {
        action: "renew",
      }),
    "voice.say": (input, context) =>
      relay(input.sessionId, context, {
        action: "say",
        id: input.id,
        text: input.text,
      }),
    "voice.context": (input, context) =>
      relay(input.sessionId, context, {
        action: "context",
        view: input.view,
      }),
    "voice.stop": async (input, context) => {
      await stop(input.sessionId, context);
      return rpcSuccess({});
    },
  };
}
