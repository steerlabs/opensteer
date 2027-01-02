import {
  cloudComputerStopWorkersWarning,
  cloudWords,
  linuxAvailabilityDetail,
  linuxKeepStoppedDetail,
  linuxWakeDetail,
  personalComputerPower,
  linuxWorkspaceTitles,
  restartDetail,
  sizeView,
  workersTitle,
  workersView,
} from "@opensteer/client/computers";
import {
  sharedFolderPowerWarning,
  updateRestartNotice,
  type LinuxWorkspace,
  type LinuxWorkspaceChangeRequest,
} from "@opensteer/control-plane-protocol";
import { Alert } from "react-native";
import { phoneShowsCloudComputerPrice } from "./cloud-computer-entry.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";

export function linuxWorkspaceSection(
  workspace: LinuxWorkspace,
  pending: boolean,
  submit: (request: LinuxWorkspaceChangeRequest) => void,
  personalLinux = false,
  given = false,
  homeSilent = false,
): NativeSettingsSection {
  const { state, device, revision, alwaysOn, activeWorkers } = workspace;
  const risk = sharedFolderPowerWarning(workspace);
  const power = personalLinux ? personalComputerPower(workspace, !pending && !homeSilent) : null;
  const setup = state === "available";
  const running = state === "running";
  const failed = state === "failed" && !power?.pending;
  const resting = workspace.trafficToday?.rest;
  const sleeping = !resting && state === "stopped" && workspace.autoWake;
  const transitioning = state === "starting" || state === "stopping";
  const waiting = pending || transitioning;
  const change = (value: LinuxWorkspaceChangeRequest["change"]) => {
    // Permission withdrawal remains available while Linux starts or stops.
    const revoke = value.kind === "stop-workers" || (value.kind === "ssh-wake" && !value.enabled);
    if (pending || (transitioning && !revoke)) return;
    submit({ revision, change: value });
  };
  const status = resting
    ? null
    : (power?.detail ??
      (sleeping
        ? linuxWakeDetail(workspace)
        : state === "stopped"
          ? "Start Linux to run tasks again."
          : failed
            ? "We couldn’t confirm the state of Linux. It may still be running." +
              (risk ? "" : " You can start or stop it here.")
            : setup
              ? "Install Linux apps and run agents in your projects with your laptop closed."
              : "Opensteer stays online when Linux stops."));
  const rows: NativeSettingsRow[] = [
    {
      key: "status",
      kind: "status",
      tone: power?.tone ?? (running ? "good" : failed ? "attention" : "neutral"),
      label: power?.label ?? (sleeping ? "Linux is sleeping" : linuxWorkspaceTitles[state]),
      detail: [status, !personalLinux && workspace.trafficNotice].filter(Boolean).join("\n"),
    },
  ];

  if (personalLinux) {
    if (
      running &&
      !workspace.connectionPendingUpdate &&
      (device === "available" || device === "expired")
    ) {
      rows.push({
        key: "connect",
        kind: "button",
        label: cloudWords("cloud.personal.retry"),
        detail: cloudWords("cloud.personal.retryDetail"),
        disabled: waiting,
        onPress: () =>
          Alert.alert("Try setup again?", cloudWords("cloud.personal.retryConfirm"), [
            { text: "Cancel", style: "cancel" },
            {
              text: cloudWords("cloud.personal.retry"),
              onPress: () => change({ kind: "connect" }),
            },
          ]),
      });
    }
  } else if (workspace.connectionPendingUpdate) {
    rows.push({
      key: "device",
      kind: "status",
      tone: "neutral",
      label: "Waiting for Opensteer",
      detail: "You can connect once your Cloud Computer confirms Linux support.",
    });
  } else if (setup || running || (state === "starting" && device === "connecting")) {
    if (device === "online" || device === "connecting") {
      rows.push({
        key: "device",
        kind: "status",
        tone: device === "online" ? "good" : "neutral",
        label: device === "online" ? "Connected to Opensteer" : "Connecting to Opensteer…",
        detail:
          device === "online"
            ? "In New task, tap Run on and select Linux workspace. Tap the message field, then Choose AI to sign in on Linux if needed. Open Devices to check or restore access."
            : "Linux will appear in Devices when it connects.",
      });
    } else if (
      device === "available" ||
      (running && (device === "offline" || device === "expired"))
    ) {
      const reconnect = device === "offline";
      rows.push({
        key: "connect",
        kind: "button",
        label: setup ? "Set up and connect" : reconnect ? "Connect again" : "Connect to Opensteer",
        detail: setup
          ? "Start Linux without an SSH key."
          : reconnect
            ? "Linux retries automatically. Check access in Devices. Connect again only if you removed Linux."
            : device === "expired"
              ? "Your last connection request expired."
              : "Use your installed Linux tools for tasks in Opensteer.",
        disabled: waiting,
        onPress: () => {
          if (waiting) return;
          Alert.alert(
            reconnect ? "Connect Linux again?" : "Connect Linux to Opensteer?",
            [
              setup ? "This starts your Linux workspace. No SSH key is required." : null,
              "Agents in this Opensteer can read and change files and run commands on Linux. The Linux account can install software as an administrator.",
              reconnect
                ? "Only reconnect if you removed the previous device. A new connection can appear as a separate device."
                : null,
              "Browser and app access start off. You can change access or remove Linux in Devices.",
            ]
              .filter(Boolean)
              .join("\n\n"),
            [
              { text: "Cancel", style: "cancel" },
              { text: "Connect Linux", onPress: () => change({ kind: "connect" }) },
            ],
          );
        },
      });
    }
  }
  if (running && workspace.keys.length && !workspace.ssh) {
    rows.push({
      key: "ssh",
      kind: "text",
      label: workspace.sshDelayed ? "SSH is taking longer than usual" : "Setting up SSH…",
      detail:
        "Linux is running. SSH connection details will appear in Cloud Computer settings on your computer.",
    });
  }
  // Nothing reaches a personal Linux computer from outside, so no key can open it.
  if (!personalLinux && (setup || (running && !workspace.keys.length)) && !device) {
    rows.push({
      key: "ssh",
      kind: "text",
      label: setup ? "Set up from a computer" : "Use SSH from a computer",
      detail: "Add an SSH public key in Cloud Computer settings on your computer.",
    });
  }

  const wake = workspace.sshWake;
  if (wake) {
    for (const { id, fingerprint } of wake.grants)
      rows.push({
        key: `ssh-wake-${id}`,
        kind: "button",
        label: "Turn off SSH wake",
        detail: `SSH and T3 Code shortcuts using this key can wake Linux after idle sleep, which can cost money.\n${fingerprint}`,
        disabled: pending,
        onPress: () => {
          if (pending) return;
          Alert.alert(
            "Turn off SSH wake?",
            `This disables the shortcut for this key. Direct SSH access and open sessions stay available.\n\n${fingerprint}`,
            [
              { text: "Cancel", style: "cancel" },
              {
                text: "Turn off SSH wake",
                onPress: () =>
                  change({
                    kind: "ssh-wake",
                    accessRevision: wake.revision,
                    fingerprint,
                    enabled: false,
                  }),
              },
            ],
          );
        },
      });
  }

  // What costs more is allowed on a computer, where its price stands beside it: larger sizes and
  // a higher daily limit are not offered here.
  const size = sizeView(workspace, !phoneShowsCloudComputerPrice);
  if (size) {
    const { keep, keepLabel } = size;
    rows.push({
      key: "size",
      kind: "text",
      label: size.title,
      ...(size.detail ? { detail: size.detail } : {}),
    });
    if (keep && keepLabel)
      rows.push({
        key: "keep-size",
        kind: "button",
        label: keepLabel,
        disabled: waiting,
        onPress: () => change(keep),
      });
  }
  const update = updateRestartNotice(workspace);
  if (update) rows.push({ key: "update", kind: "text", role: "note", label: update });
  if (size?.restart) {
    const { restart } = size;
    rows.push({
      key: "resize",
      kind: "button",
      label: "Restart now",
      disabled: waiting,
      onPress: () => {
        if (waiting) return;
        Alert.alert(
          "Restart now?",
          `${size.detail} ${restartDetail} Opensteer on your Mac or PC lists what runs there now.`,
          [
            { text: "Cancel", style: "cancel" },
            { text: "Restart now", style: "destructive", onPress: () => change(restart) },
          ],
        );
      },
    });
  }

  const workers = workersView(workspace, given ? "given" : "linux");
  if (workers) {
    const label = workers.title ?? workersTitle;
    const offTitle = workers.offTitle ?? "Turn off extra computers";
    const flip = () => {
      if (workers.change) change(workers.change);
    };
    rows.push({
      key: "workers",
      kind: "toggle",
      label,
      value: workers.on,
      disabled: pending || !workers.change,
      // The phone can't change the limit, so it says what can.
      detail: workers.day
        ? [
            workers.detail,
            workspace.workerDayMostUsd && workers.day.detail,
            "You can change the daily limit in Opensteer on your Mac or PC.",
          ]
            .filter(Boolean)
            .join(" ")
        : workers.detail,
      onChange: (value) => {
        if (value === workers.on) return;
        if (!workers.warning) flip();
        else
          Alert.alert(`${offTitle}?`, workers.warning, [
            { text: "Cancel", style: "cancel" },
            { text: "Turn off", style: "destructive", onPress: flip },
          ]);
      },
    });
    for (const box of workers.sandboxes ?? []) {
      rows.push({
        key: `sandbox-${box.name}`,
        kind: "text",
        label: `${box.name} · ${box.status}`,
        detail: box.detail,
      });
    }
  }
  if (!resting && (state === "stopped" || failed)) {
    rows.push({
      key: "start",
      kind: "button",
      label: power?.start ?? "Start Linux",
      disabled: waiting,
      onPress: () => change({ kind: "start" }),
    });
  }
  if (sleeping && !power) {
    rows.push({
      key: "keep-stopped",
      kind: "button",
      label: "Keep Linux stopped",
      detail: risk ?? linuxKeepStoppedDetail,
      disabled: waiting,
      onPress: () => {
        change({ kind: "stop" });
      },
    });
  }
  if (running || failed || (sleeping && power)) {
    rows.push({
      key: "stop",
      kind: "button",
      label: power?.stop ?? "Stop Linux",
      disabled: waiting,
      ...(sleeping ? { detail: risk ?? cloudWords("cloud.personal.noWake") } : {}),
      onPress: () => {
        if (waiting) return;
        Alert.alert(
          power?.question ?? "Stop Linux?",
          [
            power?.warning ??
              "Save your work first. This closes programs and SSH sessions. You can lose unsaved work. Opensteer tasks will wait for you to start Linux.",
            ...(risk ? [risk] : []),
            ...(activeWorkers ? [cloudComputerStopWorkersWarning(workspace, false)] : []),
          ].join("\n\n"),
          [
            { text: "Cancel", style: "cancel" },
            {
              text: power?.stop ?? "Stop Linux",
              style: "destructive",
              onPress: () => change({ kind: "stop" }),
            },
          ],
        );
      },
    });
  }
  if (!setup && !workspace.keepRunningOff) {
    rows.push({
      key: "always-on",
      kind: "toggle",
      label: power?.keepRunning ?? "Keep Linux running",
      value: alwaysOn,
      disabled: waiting || state === "failed",
      detail: linuxAvailabilityDetail(workspace, personalLinux),
      onChange: (value) => {
        if (state !== "failed" && value !== alwaysOn)
          change({ kind: "availability", alwaysOn: value });
      },
    });
  }
  const planHasSandboxes =
    workspace.plan &&
    (workspace.plan.sandbox.included > 0 ||
      activeWorkers > 0 ||
      Boolean(workspace.plan.sandboxes?.length));
  return {
    key: "linux-workspace",
    title: workspace.plan
      ? planHasSandboxes
        ? "Main computer and sandboxes"
        : "Main computer"
      : personalLinux
        ? cloudWords("cloud.personal.power")
        : "Linux workspace",
    rows,
  };
}

/** Whether the switch still means what it meant when the person touched it. */
export function sameWorkerAccess(before: LinuxWorkspace, now: LinuxWorkspace) {
  return (
    before.workerAccess !== undefined &&
    before.workerAccess.revision === now.workerAccess?.revision &&
    before.workerAccess.limit === now.workerAccess.limit &&
    before.workerLimit === now.workerLimit
  );
}
