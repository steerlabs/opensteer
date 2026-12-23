import {
  backgroundTextResult,
  Deferred,
  withBackgroundTextDirectory,
  type HarnessGenerateTextInput,
  type HarnessGenerateTextResult,
} from "@opensteer/harness";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { OpencodeApi } from "./api.js";
import type { OpencodeHarnessConfig } from "./config.js";
import {
  opencodeInspectionConfiguration,
  opencodeModel,
  writeOpencodeConfigurationFile,
} from "./configuration.js";
import {
  opencodeCacheHome,
  syncCredentials,
  validateOpencodeModelVariant,
  waitForCatalog,
} from "./credentials.js";
import { OpencodeEventFollower } from "./event-follower.js";
import { harnessFailure, OpencodeHttpError, providerFailure } from "./failures.js";
import type { OpencodeHarnessDependencies } from "./opencode-driver.js";
import type { ModelRef } from "./protocol.js";
import { OpencodeServer, whileAlive, type RunningOpencodeServer } from "./server.js";
import { opencodeCompatibleSourceId } from "./sources.js";

export function generateOpencodeText(
  { context, prompt, modelSelection, signal }: HarnessGenerateTextInput,
  config: OpencodeHarnessConfig,
  sourceId: string,
  dependencies: OpencodeHarnessDependencies,
): Promise<HarnessGenerateTextResult> {
  return backgroundTextResult(signal, () =>
    withBackgroundTextDirectory(context, signal, async (directory) => {
      const requestedModel = opencodeModel(sourceId, modelSelection);
      const settings = config.models[requestedModel.id];
      const configHome = join(directory, "config");
      await writeOpencodeConfigurationFile(configHome, {
        ...opencodeInspectionConfiguration({
          providerId: requestedModel.providerID,
          modelId: requestedModel.id,
          baseUrl: config.baseUrl,
          sourceId,
          ...(settings?.contextWindow ? { modelContextWindow: settings.contextWindow } : {}),
          ...(settings?.maxOutputTokens ? { modelMaxOutputTokens: settings.maxOutputTokens } : {}),
        }),
        model: `${requestedModel.providerID}/${requestedModel.id}${requestedModel.variant ? `#${requestedModel.variant}` : ""}`,
        permissions: [{ action: "*", resource: "*", effect: "deny" }],
      });
      const server = await OpencodeServer.start({
        ...(dependencies.arguments ? { args: dependencies.arguments } : {}),
        ambient: context.providerState.kind === "ambient",
        configHome,
        cacheHome: opencodeCacheHome(context.providerState),
        dataHome: join(directory, "data"),
        disableModelsFetch: sourceId === opencodeCompatibleSourceId,
        environment: context.environment,
        executable: dependencies.executable,
        mode: "inspect",
        signal,
        stateHome: join(directory, "state"),
        transport: dependencies.transport,
        workingDirectory: directory,
        wrapProcessLaunch: context.wrapProcessLaunch,
      });
      const api = server.api(directory).withSignal(signal);
      try {
        await syncCredentials(api, context.providerState, (secret) => server.secrets.push(secret));
        const catalogEntry = await waitForCatalog(api, requestedModel, signal);
        const model = validateOpencodeModelVariant(requestedModel, catalogEntry);
        try {
          // 2.4.5+ resolves explicit overrides in its global catalog. A configured
          // compatible model is resolved through the disposable server's default.
          const override = sourceId === opencodeCompatibleSourceId ? undefined : model;
          return (await api.generateText(prompt, override)).text;
        } catch (error) {
          if (!(error instanceof OpencodeHttpError) || ![403, 404].includes(error.status))
            throw error;
          return await generateInSession(server, api, signal, prompt, model);
        }
      } catch (error) {
        throw harnessFailure(error, "OpenCode text generation failed", server.secrets);
      } finally {
        await server.stop();
      }
    }),
  );
}

async function generateInSession(
  server: RunningOpencodeServer,
  api: OpencodeApi,
  parent: AbortSignal,
  prompt: string,
  model: ModelRef,
): Promise<string> {
  const { id } = await api.createSession(model, [{ action: "*", resource: "*", effect: "deny" }]);
  const promptId = `msg_os_title_${randomUUID()}`;
  const end = new Deferred<{ error?: unknown }>();
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  const cancel = (error: unknown) => end.resolve({ error });
  const follower = new OpencodeEventFollower({
    server,
    signal,
    handle(event) {
      const { data } = event;
      if (!("sessionID" in data) || data.sessionID !== id) return;
      if (event.type === "session.execution.succeeded") end.resolve({});
      if (event.type === "session.execution.failed")
        cancel(providerFailure(event.data.error, server.secrets));
      if (event.type === "session.execution.interrupted")
        cancel(new Error("OpenCode text generation was interrupted"));
    },
    afterFlush() {},
    isRelevant: (session) => session === id,
    onFatal: cancel,
    async reconcile(recovery) {
      const history = await api.withSignal(recovery).messages(id);
      const terminal = history.data.find((message) => message.type === "idle");
      if (terminal?.outcome === "succeeded") end.resolve({});
      else if (terminal) cancel(providerFailure(terminal.error, server.secrets));
    },
  });
  try {
    await follower.ready();
    await api.prompt(id, { id: promptId, text: prompt });
    const result = await whileAlive(AbortSignal.any([signal, server.exitSignal]), end.promise);
    if (result.error) throw result.error;
    const messages = [];
    for await (const message of api.paginateMessages(id)) {
      if (message.id === promptId) break;
      if (message.type === "assistant") messages.push(message);
    }
    return messages
      .reverse()
      .flatMap(
        (message) =>
          message.content?.flatMap((part) =>
            part.type === "text" && part.text ? [part.text] : [],
          ) ?? [],
      )
      .join("");
  } finally {
    controller.abort();
    await follower.done;
    await api.deleteSession(id).catch(() => undefined);
  }
}
