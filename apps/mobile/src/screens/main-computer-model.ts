import {
  mainComputerHold,
  mainComputerWords,
  waitingCloudComputer,
  waitingCloudComputerView,
  type WaitingCloudAction,
} from "@opensteer/client/computers";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";

/**
 * The phone's Main computer rows on Devices: the computer and Change…, or, while Opensteer moves
 * or is paused, that status in their place (with Stop while the move can still be stopped).
 */
export function mainComputerRows(input: {
  readonly status: MainComputerStatus | undefined;
  readonly computer: NativeSettingsRow;
  /** Null while the Home can't be reached, which would have to answer it. */
  readonly onChange: (() => void) | null;
  readonly onStop: () => void;
  readonly onCloud?: (action: WaitingCloudAction, computerId: string) => void;
  readonly onResume?: (id: string) => void;
}): readonly NativeSettingsRow[] {
  const hold = mainComputerHold(input.status);
  const restoreId = hold?.kind === "paused" ? hold.restoreId : undefined;
  if (hold?.kind === "paused")
    return [
      {
        key: "main-paused",
        kind: "status",
        tone: "attention",
        label: hold.title,
        detail: hold.detail,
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
  if (hold?.kind === "moving")
    return [
      {
        key: "main-moving",
        kind: "status",
        tone: "attention",
        label: hold.title,
        detail: hold.step,
      },
      ...(hold.canStop
        ? [
            {
              key: "main-stop",
              kind: "button" as const,
              label: mainComputerWords("move.stop"),
              destructive: true,
              onPress: input.onStop,
            },
          ]
        : []),
    ];
  const waiting = waitingCloudComputer(input.status);
  const cloud = waiting && waitingCloudComputerView(waiting);
  const choice = (action: WaitingCloudAction): NativeSettingsRow => ({
    key: `main-cloud-${action}`,
    kind: "button",
    label: mainComputerWords(`ready.${action}`),
    onPress: () => input.onCloud?.(action, waiting!.computerId),
  });
  return [
    input.computer,
    ...(cloud
      ? [
          {
            key: "main-cloud-ready",
            kind: "status" as const,
            tone: "neutral" as const,
            label: cloud.title,
            detail: cloud.detail,
          },
        ]
      : []),
    ...(input.onCloud && input.onChange && cloud?.action ? [choice(cloud.action)] : []),
    ...(input.onCloud && input.onChange && cloud?.canStop ? [choice("stop")] : []),
    // Only a main computer the Opensteer account manages can change: the Home says so by
    // publishing its status.
    ...(input.status && input.onChange
      ? [
          {
            key: "main-change",
            kind: "button" as const,
            label: mainComputerWords("change"),
            onPress: input.onChange,
          },
        ]
      : []),
  ];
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
