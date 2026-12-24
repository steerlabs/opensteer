import type {
  HostApiCommand,
  HostApiCommandOutput,
  PluginChange,
  SkillView,
} from "@opensteer/protocol";
import { HostClientRequestError } from "../host/client.js";

/** The skills in the preview's agent home folder, and who hears that plugins changed. */
export class MockSettingsFixtures {
  readonly listeners = new Set<
    (message: { type: "host.plugins-changed" } & PluginChange) => void
  >();
  #skills: SkillView[] = [
    {
      name: "writing-style",
      description: "How to write the way you do.",
      enabled: true,
      revision: 0,
    },
  ];
  readonly #changed: () => void;
  constructor(changed: () => void) {
    this.#changed = changed;
  }
  skills(): SkillView[] {
    return this.#skills.map((skill) => ({ ...skill }));
  }
  setSkill(command: Extract<HostApiCommand, { type: "skill.enabled.set" }>): HostApiCommandOutput {
    const skill = this.#skills.find(({ name }) => name === command.name);
    if (!skill)
      throw new HostClientRequestError({
        code: "not_found",
        status: 404,
        message: "Skill not found.",
      });
    if (skill.revision !== command.expectedRevision)
      throw new HostClientRequestError({
        code: "conflict",
        status: 409,
        message: "Skill changed. Reload before editing.",
      });
    skill.enabled = command.enabled;
    skill.revision += 1;
    for (const listener of this.listeners) listener({ type: "host.plugins-changed" });
    this.#changed();
    return { type: command.type, enabled: skill.enabled, revision: skill.revision };
  }
}
