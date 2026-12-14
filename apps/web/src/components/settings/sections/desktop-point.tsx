import { useState } from "react";
import { DesktopPointShortcutSchema, type DesktopPointBridge } from "@opensteer/protocol/desktop";
import {
  setDesktopPointEnabled,
  setDesktopPointShortcut,
  useDesktopPointSettings,
} from "../../../desktop/point-store.js";
import { SettingsError, SettingsRow, SettingsSelect, SettingsSwitch } from "../primitives.js";

const shortcutChoices = [
  { value: "Alt+Space", label: "⌥ Space" },
  { value: "Control+Alt+P", label: "⌃ ⌥ P" },
  { value: "", label: "No shortcut" },
] as const;

export function DesktopPointRows({ bridge }: { readonly bridge: DesktopPointBridge | undefined }) {
  const state = useDesktopPointSettings(bridge);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!state?.available) return null;

  const update = (change: () => Promise<unknown>) => {
    if (pending) return;
    setPending(true);
    setError(null);
    void change()
      .catch(() => setError("Couldn’t change Point and Ask settings. Try again."))
      .finally(() => setPending(false));
  };
  const shortcut = shortcutChoices.find((choice) => choice.value === state.shortcut)!.label;
  return (
    <>
      <SettingsRow
        id="settings-point"
        title="Point and Ask"
        detail={
          state.enabled
            ? "Pick an area or highlighted text in any app. Your current interface receives the selection before you send."
            : "Off on this Mac for both Standard and Custom."
        }
        action={
          <SettingsSwitch
            label="Point and Ask"
            checked={state.enabled}
            disabled={pending}
            onChange={(enabled) => update(() => setDesktopPointEnabled(enabled, bridge))}
          />
        }
      />
      {state.enabled && (
        <SettingsRow
          id="settings-point-shortcut"
          title="Point shortcut"
          detail={
            state.conflict
              ? `${shortcut} is already used by another app. Choose another shortcut.`
              : state.shortcut === ""
                ? "No global shortcut. Use File → Point and Ask… from the menu bar."
                : `Press ${shortcut} from any app.`
          }
          action={
            <SettingsSelect
              label="Point shortcut"
              value={state.shortcut}
              disabled={pending}
              options={shortcutChoices}
              onChange={(value) =>
                update(() =>
                  setDesktopPointShortcut(DesktopPointShortcutSchema.parse(value), bridge),
                )
              }
            />
          }
        />
      )}
      <SettingsError message={error} />
    </>
  );
}
