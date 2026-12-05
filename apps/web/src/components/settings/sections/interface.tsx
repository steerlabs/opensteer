import { useState } from "react";
import { unwrapRpcResult } from "@opensteer/client/host";
import { uiSafeModeCookie, type UiBuild, type UiPlatform } from "@opensteer/protocol";
import { useShell } from "../../app-shell.js";
import { failureWords } from "../../use-action.js";
import { SettingsError, SettingsGroup, SettingsRow } from "../primitives.js";
import { useSettingsRead } from "../use-settings-read.js";

const platforms = [
  ["web", "Web"],
  ["mobile", "Mobile"],
] as const;

function buildTitle(build: UiBuild): string {
  return `Build ${build.buildId.slice(4, 12)}`;
}

export function InterfaceGroup() {
  const { hostClient } = useShell();
  const read = useSettingsRead(
    async () => unwrapRpcResult(await hostClient.rpc["ui.get"]({})),
    "ui-builds",
    false,
    undefined,
    "interface builds",
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const safeMode = document.cookie.split(/; */u).includes(`${uiSafeModeCookie}=1`);

  async function activate(platform: UiPlatform, buildId: string | null) {
    setSaving(true);
    setError(null);
    try {
      await hostClient.dispatch({
        type: "ui.activate",
        idempotencyKey: `ui-activate:${crypto.randomUUID()}`,
        platform,
        buildId,
      });
      if (platform === "web" && !safeMode && /^(http|https):$/u.test(window.location.protocol)) {
        window.location.reload();
      } else {
        read.reload();
      }
    } catch (caught) {
      setError(failureWords(caught) ?? "Could not switch the interface.");
    } finally {
      setSaving(false);
    }
  }

  if (!read.data) return read.error ? <SettingsError message={read.error} /> : null;
  return (
    <SettingsGroup heading="Interface" headingId="settings-general-interface">
      {safeMode ? (
        <SettingsRow
          title="Safe mode is on"
          detail="This browser is using the standard interface."
          action={
            <a className="btn" href="/?safe-mode=0">
              Leave safe mode
            </a>
          }
        />
      ) : null}
      {platforms.map(([platform, title]) => {
        const { active, builds } = read.data!.platforms[platform];
        return (
          <div key={platform}>
            <SettingsRow
              title={title}
              detail={
                active?.compatible
                  ? `Active: ${buildTitle(active)}`
                  : active
                    ? "Standard is active. The selected build needs to be rebuilt for this Home."
                    : "Standard"
              }
              action={
                active ? (
                  <button
                    className="btn"
                    type="button"
                    disabled={saving}
                    onClick={() => void activate(platform, null)}
                  >
                    Use standard interface
                  </button>
                ) : undefined
              }
            />
            {builds.map((build) => (
              <SettingsRow
                key={build.buildId}
                title={buildTitle(build)}
                detail={[
                  new Date(build.createdAt).toLocaleString(),
                  build.author.label,
                  !build.compatible
                    ? "Incompatible"
                    : build.buildId === active?.buildId
                      ? "Active"
                      : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                action={
                  build.compatible && build.buildId !== active?.buildId ? (
                    <button
                      className="btn"
                      type="button"
                      disabled={saving}
                      aria-label={`Activate ${title.toLowerCase()} ${buildTitle(build).toLowerCase()}`}
                      onClick={() => void activate(platform, build.buildId)}
                    >
                      Activate
                    </button>
                  ) : undefined
                }
              />
            ))}
          </div>
        );
      })}
      {error || read.error ? <SettingsError message={(error ?? read.error)!} /> : null}
    </SettingsGroup>
  );
}
