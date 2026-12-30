import {
  mainComputerPaused,
  mainComputerStayedLine,
  mainComputerStopLabel,
  mainComputerSwitch,
  mainComputerWords,
  type MainComputerSwitchView,
  type RunAgentsHereView,
} from "@opensteer/client/computers";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";

/**
 * The phone's Main computer rows on Devices: the computer, and the one Opensteer can switch to or
 * is switching to with its Switch and Stop; or, while Opensteer is paused, that.
 */
export function mainComputerRows(input: {
  readonly account?: Parameters<typeof mainComputerSwitch>[3];
  readonly status: MainComputerStatus | undefined;
  readonly computer: NativeSettingsRow;
  /** What to sign in to after a switch to the Cloud Computer that waits (`signInsAfterSwitch`). */
  readonly signIns?: string | null;
  /** False while the Home can't be reached, which would have to answer Switch and Stop. */
  readonly live: boolean;
  readonly onSwitch: (target: NonNullable<MainComputerSwitchView["target"]>) => void;
  readonly onStop: (stops: NonNullable<MainComputerSwitchView["stops"]>) => void;
  readonly onResume?: (id: string) => void;
}): readonly NativeSettingsRow[] {
  const paused = mainComputerPaused(input.status);
  const restoreId = paused?.restoreId;
  if (paused)
    return [
      {
        key: "main-paused",
        kind: "status",
        tone: "attention",
        label: paused.title,
        detail: paused.detail,
      },
      ...(restoreId && input.onResume
        ? [
            {
              key: "main-resume",
              kind: "button" as const,
              label: "Resume",
              onPress: () => input.onResume?.(restoreId),
            },
          ]
        : []),
    ];
  const view = mainComputerSwitch(input.status, input.computer.label, input.signIns, input.account);
  if (view?.blocked && view.line)
    return [
      input.computer,
      {
        key: "main-switch",
        kind: "button",
        label: view.name,
        acts: mainComputerWords("switch.action"),
        disabled: true,
        detail: view.line,
        onPress: () => {},
      },
    ];
  // A Cloud Computer that waits says it on its own row.
  const stayed = view ? null : mainComputerStayedLine(input.status, input.computer.label);
  const { stops, target } = view ?? {};
  const { live } = input;
  return [
    input.computer,
    ...(stayed
      ? [{ key: "main-stayed", kind: "text" as const, role: "note" as const, label: stayed }]
      : []),
    ...(view
      ? [
          {
            key: "main-switch",
            kind: "status" as const,
            tone: view.now ? ("attention" as const) : ("neutral" as const),
            label: view.name,
            ...(view.line ? { detail: view.line } : {}),
          },
        ]
      : []),
    ...(live && target
      ? [
          {
            key: "main-switch-now",
            kind: "button" as const,
            label: mainComputerWords("switch.action"),
            onPress: () => input.onSwitch(target),
          },
        ]
      : []),
    ...(live && stops
      ? [
          {
            key: "main-switch-stop",
            kind: "button" as const,
            label: mainComputerStopLabel(stops),
            onPress: () => input.onStop(stops),
          },
        ]
      : []),
  ];
}

/** On another computer's own page: the agents can run there. Null for the one they run on. */
export function runAgentsHereSection(
  view: RunAgentsHereView | null,
  signIns: string | null,
  onSwitch: (target: RunAgentsHereView["target"]) => void,
): NativeSettingsSection | null {
  if (!view) return null;
  const { line, target } = view;
  const label = mainComputerWords("switch.here");
  return {
    key: "run-agents-here",
    title: "",
    rows: [
      line
        ? { key: "run-agents-here", kind: "text", label, detail: line }
        : {
            key: "run-agents-here",
            kind: "button",
            label,
            ...(signIns ? { detail: signIns } : {}),
            onPress: () => onSwitch(target),
          },
    ],
  };
}

/** Export on the phone's Account: it needs a computer, so the phone says where to do it. */
export function exportSection(): NativeSettingsSection {
  return {
    key: "export",
    title: mainComputerWords("export.title"),
    rows: [{ key: "export-what", kind: "text", label: mainComputerWords("export.detail") }],
    footer: { text: mainComputerWords("export.phone") },
  };
}
