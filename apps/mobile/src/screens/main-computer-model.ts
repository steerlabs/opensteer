import {
  mainComputerBackupDetail,
  mainComputerHold,
  mainComputerWords,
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
  readonly onChange: () => void;
  readonly onStop: () => void;
}): readonly NativeSettingsRow[] {
  const hold = mainComputerHold(input.status);
  if (hold?.kind === "paused")
    return [
      {
        key: "main-paused",
        kind: "status",
        tone: "attention",
        label: hold.title,
        detail: hold.detail,
      },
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
  return [
    input.computer,
    // Only a main computer the Opensteer account manages can change: the Home says so by
    // publishing its status.
    ...(input.status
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

/**
 * Backups on the phone's Account: when Opensteer was last backed up, and Back up now. Export
 * needs a computer, so the phone says where to do it.
 */
export function backupSections(input: {
  readonly status: MainComputerStatus | undefined;
  readonly running: boolean;
  readonly onBackUp: () => void;
  readonly now?: Date;
}): readonly NativeSettingsSection[] {
  if (!input.status) return [];
  const running = input.running || input.status.backingUp;
  return [
    {
      key: "backups",
      title: mainComputerWords("backup.title"),
      rows: [
        {
          key: "backups-when",
          kind: "text",
          label: mainComputerBackupDetail({ ...input.status, backingUp: running }, input.now),
        },
        {
          key: "backups-now",
          kind: "button",
          label: running ? mainComputerWords("backup.running") : mainComputerWords("backup.now"),
          disabled: running,
          onPress: input.onBackUp,
        },
      ],
      footer: { text: mainComputerWords("export.phone") },
    },
  ];
}
