// Which of Copilot's own settings an SDK host has to apply follows T3 Code's Copilot provider.
import type { CopilotClient, CreateSessionOptions } from "@microsoft/copilot-sdk";
import { isRecord } from "@opensteer/shared/isRecord";

type SettingsDocument = Awaited<
  ReturnType<CopilotClient["rpc"]["user"]["settings"]["get"]>
>["settings"];
type Sandbox = NonNullable<NonNullable<CreateSessionOptions["permissions"]>["sandbox"]>;

/**
 * What the person chose in Copilot's `settings.json` that its CLI applies and
 * the SDK leaves to its host. The runtime reads the rest itself: MCP servers,
 * plugins, hooks and instructions.
 */
export interface CopilotUserSettings {
  readonly allowedUrls: readonly string[];
  /** The person's own guidance for the review behind Auto. */
  readonly assistedApprovalInstructions?: string;
  readonly coauthor: boolean;
  /** Move to Copilot's Auto model by itself when the chosen one is rate limited. */
  readonly continueOnAutoMode: boolean;
  readonly deniedUrls: readonly string[];
  readonly disabledSkills: readonly string[];
  readonly imageGeneration: boolean;
  readonly memory: boolean;
  /** Absent unless set: naming it at all overrides Copilot's own default. */
  readonly programmaticToolCalling?: boolean;
  readonly sandbox?: Sandbox;
  readonly skillDirectories: readonly string[];
}

export function copilotUserSettings(document: SettingsDocument): CopilotUserSettings {
  const setting = (name: string) => {
    const entry: unknown = document[name];
    return isRecord(entry) ? entry : {};
  };
  const strings = (name: string) => {
    const { value } = setting(name);
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  };
  const sandbox = setting("sandbox");
  const instructions = setting("assistedApprovalInstructions").value;
  const programmatic = setting("programmaticToolCalling").value;
  return {
    allowedUrls: strings("allowedUrls"),
    ...(typeof instructions === "string" && instructions.trim()
      ? { assistedApprovalInstructions: instructions }
      : {}),
    coauthor: setting("includeCoAuthoredBy").value !== false,
    continueOnAutoMode: setting("continueOnAutoMode").value === true,
    deniedUrls: strings("deniedUrls"),
    disabledSkills: strings("disabledSkills"),
    imageGeneration: setting("imageGeneration").value === true,
    memory: setting("memory").value !== false,
    ...(typeof programmatic === "boolean" ? { programmaticToolCalling: programmatic } : {}),
    ...(isRecord(sandbox.value) && sandbox.value.enabled === true
      ? {
          sandbox: {
            ...(isRecord(sandbox.default) ? sandbox.default : {}),
            ...sandbox.value,
            enabled: true,
          } as Sandbox,
        }
      : {}),
    skillDirectories: strings("skillDirectories"),
  };
}
