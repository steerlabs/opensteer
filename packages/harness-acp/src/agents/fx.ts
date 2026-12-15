// fx exposes a read-only catalog per backend. Switching an ACP session just
// to enumerate models can change saved settings on the user's machine.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ModelIdSchema, ModelProviderIdSchema } from "@opensteer/core";
import type {
  HarnessModelDescriptor,
  HarnessProcessLaunch,
  HarnessSessionContext,
} from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";

const backends = new Map([
  ["Vercel AI Gateway", "gateway"],
  ["Google", "google"],
  ["Codex subscription", "codex"],
  ["Grok subscription", "grok"],
]);
const catalog = z.object({
  ids: z.array(z.string()),
  models: z
    .array(
      z.object({
        id: z.string(),
        name: z.string().nullish(),
        efforts: z.array(z.string()).nullish(),
      }),
    )
    .nullish(),
});
const validBackend = /^[a-zA-Z][\w-]{0,99}$/u;

async function configuredBackends(env: HarnessProcessLaunch["environment"]) {
  const home = env.FX_HOME || (env.HOME && join(env.HOME, ".fx"));
  if (!home) return [];
  try {
    const settings: unknown = JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
    if (isRecord(settings) && isRecord(settings.providers))
      return Object.keys(settings.providers)
        .filter((id) => validBackend.test(id))
        .slice(0, 16);
  } catch {
    /* fx may have no profile yet. */
  }
  return [];
}

export function fxLaunch(
  launch: HarnessProcessLaunch,
  selection: HarnessSessionContext["modelSelection"],
): HarnessProcessLaunch {
  const model = selection.nativeModelId;
  if (!model || !selection.modelId.endsWith("/" + model)) return launch;
  const provider = selection.modelId.slice(0, -model.length - 1);
  if (!validBackend.test(provider)) return launch;
  return {
    ...launch,
    environment: { ...launch.environment, FX_PROVIDER: provider, FX_MODEL: model },
  };
}

type Query = (
  launch: HarnessProcessLaunch,
  args: string[],
  signal: AbortSignal,
) => Promise<unknown>;
export async function fxCatalog(launch: HarnessProcessLaunch, signal: AbortSignal, query: Query) {
  const initial = await query(launch, ["status", "--json"], signal);
  if (!isRecord(initial)) return undefined;
  const name =
    typeof initial.model_source === "string" ? initial.model_source : "Vercel AI Gateway";
  const first = backends.get(name) ?? name;
  const providers = [
    ...new Set([first, ...backends.values(), ...(await configuredBackends(launch.environment))]),
  ].filter((id) => validBackend.test(id));
  let authenticated = false;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  async function readProvider(provider: string) {
    const models: HarnessModelDescriptor[] = [];
    const active = provider === first;
    const backend = active
      ? launch
      : {
          ...launch,
          environment: { ...launch.environment, FX_PROVIDER: provider, FX_MODEL: "default" },
        };
    const status = active ? initial : await query(backend, ["status", "--json"], deadline);
    if (
      !isRecord(status) ||
      typeof status.auth !== "string" ||
      !status.auth ||
      status.auth === "missing"
    )
      return models;
    authenticated = true;
    const response = catalog.safeParse(await query(backend, ["models", "--json"], deadline));
    if (!response.success) return models;
    const metadata = new Map(response.data.models?.map((m) => [m.id, m]));
    for (const id of new Set(response.data.ids.map((id) => id.trim()).filter(Boolean))) {
      const modelId = ModelIdSchema.safeParse(provider + "/" + id);
      if (!modelId.success) continue;
      const info = metadata.get(id);
      const efforts = [
        ...new Set(info?.efforts?.filter((item) => item.trim() && item.length <= 120)),
      ].slice(0, 32);
      const effort =
        typeof status.effort === "string" && efforts.includes(status.effort)
          ? status.effort
          : undefined;
      models.push({
        modelId: modelId.data,
        nativeModelId: id,
        providerId: ModelProviderIdSchema.parse("fx"),
        displayName: `${provider} · ${info?.name?.trim() || id}`.slice(0, 120),
        isDefault: active && isRecord(initial) && initial.model === id,
        options: efforts.length
          ? [
              {
                id: "effort",
                type: "select",
                label: "Reasoning effort",
                values: efforts.map((value) => ({ label: value, value })),
                ...(effort ? { defaultValue: effort } : {}),
              },
            ]
          : [],
      });
      if (models.length === 8192) break;
    }
    return models;
  }
  // Preserve the active backend first. A slow optional backend must not
  // prevent discovery of models already returned by other backends.
  const models: HarnessModelDescriptor[] = [];
  for (let i = 0; i < providers.length && !deadline.aborted && models.length < 8192; i += 3) {
    const results = await Promise.all(
      providers.slice(i, i + 3).map((provider) => readProvider(provider).catch(() => [])),
    );
    models.push(...results.flat().slice(0, 8192 - models.length));
  }
  signal.throwIfAborted();
  // Older fx versions may only describe their models through ACP.
  if (!models.length) return !authenticated && initial.auth === "missing" ? [] : undefined;
  if (!models.some((model) => model.isDefault)) models[0] = { ...models[0]!, isDefault: true };
  return models;
}
