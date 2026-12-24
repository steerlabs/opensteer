import { ActionLine } from "../action-line.js";
import { useAction } from "../use-action.js";
import { useRef } from "react";
import { Link } from "react-router";
import { mutationIdempotencyKey } from "@opensteer/client/host";
import { readSkills, setSkillEnabled } from "@opensteer/client/plugins";
import type { SkillView } from "@opensteer/protocol";
import { useShell } from "../app-shell.js";
import { Icon } from "../icon.js";
import { LoadingRows } from "../loading-rows.js";
import { SectionHeader, SettingsError } from "../settings/primitives.js";
import { useSettingsRead } from "../settings/use-settings-read.js";
import { pluginsPath } from "./plugin-paths.js";

/** The skills in the agent home folder, each with its switch. */
export function AgentHomeSkills() {
  const { hostClient } = useShell();
  const skills = useSettingsRead(() => readSkills(hostClient), "agent-home-skills", true);
  return (
    <div className="plugins-area">
      <Link className="plugins-back" to={pluginsPath}>
        <Icon name="arrow-left" />
        Plugins
      </Link>
      <SectionHeader title="Skills" lead="Instructions your agent keeps in its folder." />
      <SettingsError message={skills.error} />
      {!skills.data ? (
        skills.error ? null : (
          <LoadingRows label="Loading skills" rows={3} />
        )
      ) : skills.data.length === 0 ? (
        <p className="settings-footnote">
          No skills yet. Your agent adds one when you ask it to remember how to do something.
        </p>
      ) : (
        <div className="card" role="list">
          {skills.data.map((skill) => (
            <SkillRow key={skill.name} skill={skill} reload={skills.reload} />
          ))}
        </div>
      )}
    </div>
  );
}

function SkillRow({ skill, reload }: { readonly skill: SkillView; readonly reload: () => void }) {
  const { hostClient } = useShell();
  // A lost response may have committed, so a retry repeats the same operation.
  const attempt = useRef<{ key: string; enabled: boolean; revision: number } | null>(null);
  const action = useAction(hostClient, {
    label: "change this skill",
    done: "changed",
    happened: "this skill changed",
    execute: (operation: NonNullable<typeof attempt.current>) =>
      setSkillEnabled(
        hostClient,
        { name: skill.name, revision: operation.revision },
        operation.enabled,
        operation.key,
      ),
    reconcile: async (operation) => {
      const updated = (await readSkills(hostClient)).find(({ name }) => name === skill.name);
      if (updated?.enabled !== operation.enabled) return null;
      attempt.current = null;
      reload();
      return { kind: "confirmed", value: undefined };
    },
  });
  const pending = action.running;
  return (
    <div className="card__row" role="listitem">
      <span className="card__row-body">
        <span className="card__row-title">{skill.name}</span>
        {skill.description ? <span className="card__row-detail">{skill.description}</span> : null}
        {action.line ? <ActionLine line={action.line} /> : null}
      </span>
      <label className="settings-switch-target">
        <input
          aria-busy={pending}
          aria-label={`Use ${skill.name}`}
          checked={skill.enabled}
          className="switch"
          disabled={pending}
          onChange={() => {
            if (pending) return;
            const operation = attempt.current ?? {
              key: mutationIdempotencyKey("skill-enabled"),
              enabled: !skill.enabled,
              revision: skill.revision,
            };
            attempt.current = operation;
            void action.run(operation).then((outcome) => {
              if (outcome.kind !== "unconfirmed") attempt.current = null;
              if (outcome.kind !== "not-sent") reload();
            });
          }}
          role="switch"
          type="checkbox"
        />
      </label>
    </div>
  );
}
