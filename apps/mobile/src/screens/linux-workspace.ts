import {
  cloudWords,
  linuxAvailabilityDetail,
  linuxKeepStoppedDetail,
  linuxWakeDetail,
  personalComputerPower,
  linuxWorkspaceTitles,
  workerAccessView,
  workerConsent,
  workerDurations,
  workerSelectionSummary,
  type WorkerSelection,
} from "@opensteer/client/computers";
import type {
  LinuxWorkspace,
  LinuxWorkspaceChangeRequest,
} from "@opensteer/control-plane-protocol";
import { Alert } from "react-native";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";

export function linuxWorkspaceSection(
  workspace: LinuxWorkspace,
  pending: boolean,
  submit: (request: LinuxWorkspaceChangeRequest) => void,
  editWorkers: (selection: WorkerSelection) => void,
  reviewWorkers: () => void,
  personalLinux = false,
): NativeSettingsSection {
  const { state, device, revision, alwaysOn, activeWorkers, workerAccess } = workspace;
  const power = personalLinux ? personalComputerPower(workspace) : null;
  const setup = state === "available";
  const running = state === "running";
  const failed = state === "failed";
  const sleeping = state === "stopped" && workspace.autoWake;
  const transitioning = state === "starting" || state === "stopping";
  const waiting = pending || transitioning;
  const change = (value: LinuxWorkspaceChangeRequest["change"]) => {
    // Permission withdrawal remains available while Linux starts or stops.
    const revoke = value.kind === "stop-workers" || (value.kind === "ssh-wake" && !value.enabled);
    if (pending || (transitioning && !revoke)) return;
    submit({ revision, change: value });
  };
  const rows: NativeSettingsRow[] = [
    {
      key: "status",
      kind: "status",
      tone: power?.tone ?? (running ? "good" : failed ? "attention" : "neutral"),
      label: power?.label ?? (sleeping ? "Linux is sleeping" : linuxWorkspaceTitles[state]),
      detail:
        power?.detail ??
        (sleeping
          ? linuxWakeDetail(workspace)
          : state === "stopped"
            ? "Your apps and files are saved. Start Linux to run tasks again."
            : failed
              ? "We couldn’t confirm the state of Linux. It may still be running. You can start or stop it here."
              : setup
                ? "Install Linux apps and run agents in your projects with your laptop closed."
                : "Opensteer stays online when Linux stops."),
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
        detail: `SSH and T3 Code shortcuts using this key can wake Linux after idle sleep and incur charges.\n${fingerprint}`,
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

  const view = workerAccessView(workspace);
  if (view) {
    rows.push({
      key: "workers",
      kind: "text",
      label: "Workers",
      detail: view.detail,
    });
    if (view.workers.length && workerAccess)
      rows.push({
        key: "active-workers",
        kind: "button",
        label: "Active workers",
        opens: true,
        disabled: pending,
        onPress: () => {
          if (!pending) reviewWorkers();
        },
      });
    if (view.canAllow)
      rows.push({
        key: "allow-workers",
        kind: "button",
        label: view.allowed ? "Change limits" : "Allow workers",
        opens: true,
        disabled: waiting,
        onPress: () => {
          if (!waiting) editWorkers(view.initial);
        },
      });
    if (view.canStop && workerAccess)
      rows.push({
        key: "stop-workers",
        kind: "button",
        label: "Turn off workers",
        destructive: true,
        disabled: pending,
        onPress: () => {
          if (pending) return;
          Alert.alert("Turn off workers?", view.stopNotice, [
            { text: "Cancel", style: "cancel" },
            {
              text: "Turn off workers",
              style: "destructive",
              onPress: () =>
                change({ kind: "stop-workers", accessRevision: workerAccess.revision }),
            },
          ]);
        },
      });
  }
  if (state === "stopped" || failed) {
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
      detail: linuxKeepStoppedDetail,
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
      ...(sleeping ? { detail: cloudWords("cloud.personal.noWake") } : {}),
      onPress: () => {
        if (waiting) return;
        Alert.alert(
          power?.question ?? "Stop Linux?",
          [
            power?.warning ??
              "Save your work first. This closes programs and SSH sessions. Your saved files will be there when you start Linux again. Opensteer tasks will wait for you to start Linux.",
            ...(activeWorkers ? [cloudWords("cloud.linux.stopWorkers")] : []),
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
  if (!setup) {
    rows.push({
      key: "always-on",
      kind: "toggle",
      label: power?.keepRunning ?? "Keep Linux running",
      value: alwaysOn,
      disabled: waiting || failed,
      detail: linuxAvailabilityDetail(workspace, personalLinux),
      onChange: (value) => {
        if (!failed && value !== alwaysOn) change({ kind: "availability", alwaysOn: value });
      },
    });
  }
  return {
    key: "linux-workspace",
    title: personalLinux ? cloudWords("cloud.personal.power") : "Linux workspace",
    rows,
  };
}

/** A worker can finish and another take its place without changing the count or either revision. */
export function sameWorkerAccess(before: LinuxWorkspace, now: LinuxWorkspace, workerId?: string) {
  if (workerId !== undefined) {
    if (!now.workers || now.workers.length !== now.activeWorkers) return false;
    const worker = before.workers?.find((item) => item.id === workerId);
    const current = now.workers.find((item) => item.id === workerId);
    if (
      !worker ||
      !current ||
      worker.startedAt !== current.startedAt ||
      worker.state !== current.state
    )
      return false;
  }
  return (
    before.revision === now.revision &&
    before.state === now.state &&
    before.activeWorkers === now.activeWorkers &&
    before.workerLimit === now.workerLimit &&
    before.workerAccess !== undefined &&
    now.workerAccess !== undefined &&
    before.workerAccess.revision === now.workerAccess.revision &&
    before.workerAccess.limit === now.workerAccess.limit &&
    before.workerAccess.expiresAt === now.workerAccess.expiresAt
  );
}

/** Keep the main Linux controls within reach even when many workers are active. */
export function activeWorkersSection(
  workspace: LinuxWorkspace,
  pending: boolean,
  submit: (request: LinuxWorkspaceChangeRequest) => void,
): NativeSettingsSection {
  const workers = workerAccessView(workspace)?.workers;
  const access = workspace.workerAccess;
  if (!access || !workers?.length)
    return {
      key: "active-workers",
      title: "",
      rows: [
        {
          key: "empty",
          kind: "text",
          label: workspace.activeWorkers ? "Worker details are unavailable." : "No active workers.",
        },
      ],
    };
  return {
    key: "active-workers",
    title: "",
    rows: workers.map((worker) => ({
      key: worker.id,
      kind: "button",
      label: `Stop ${worker.title}`,
      detail: worker.detail,
      destructive: true,
      disabled: pending,
      onPress: () => {
        if (pending) return;
        Alert.alert(worker.title, worker.notice, [
          { text: "Cancel", style: "cancel" },
          {
            text: "Stop worker",
            style: "destructive",
            onPress: () =>
              submit({
                revision: workspace.revision,
                change: {
                  kind: "stop-worker",
                  accessRevision: access.revision,
                  workerId: worker.id,
                },
              }),
          },
        ]);
      },
    })),
  };
}

export function workerLimitsSection(
  workspace: LinuxWorkspace | undefined,
  selection: WorkerSelection,
  pending: boolean,
  select: (value: WorkerSelection) => void,
  confirm: () => void,
): NativeSettingsSection {
  const view = workspace && workerAccessView(workspace);
  if (!view?.canAllow)
    return {
      key: "worker-limits",
      title: "",
      rows: [
        {
          key: "changed",
          kind: "text",
          label: "Linux changed. Close this sheet and check the latest limits.",
        },
      ],
    };
  return {
    key: "worker-limits",
    title: "",
    rows: [
      {
        key: "limit",
        kind: "chips",
        label: "Maximum workers at once",
        menu: true,
        choices: view.limits,
        value: String(selection.limit),
        onChange: (value) => {
          if (!pending && view.limits.some((limit) => limit.value === value))
            select({ ...selection, limit: Number(value) });
        },
      },
      {
        key: "duration",
        kind: "chips",
        label: "Allow for",
        menu: true,
        choices: workerDurations,
        value: String(selection.durationHours ?? "always"),
        onChange: (value) => {
          const duration = workerDurations.find((entry) => entry.value === value);
          if (!pending && duration) select({ ...selection, durationHours: duration.hours });
        },
      },
      { key: "consent", kind: "text", label: workerConsent(selection) },
      {
        key: "confirm",
        kind: "button",
        label: view.allowed ? "Update limits" : "Allow access",
        detail: workerSelectionSummary(selection),
        disabled: pending,
        onPress: () => {
          if (!pending) confirm();
        },
      },
    ],
  };
}
