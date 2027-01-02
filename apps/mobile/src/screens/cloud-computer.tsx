import { phoneOffersCloudComputer } from "../computers/cloud-computer-offer.js";
import { phoneShowsCloudComputerPrice } from "./cloud-computer-entry.js";
import {
  cloudComputerDeleteInput,
  cloudComputerDeleteWarning,
  cloudComputerWebsite,
  cloudComputerSuspendDetail,
  cloudWords,
  sharedFolderWarning,
  type CloudComputerDetail,
  type CloudComputerScreen as CloudScreen,
} from "@opensteer/client/computers";
import {
  useCloudComputerSettings,
  useCloudComputerDirectory,
  useCloudComputerStore,
  useProblemReport,
} from "@opensteer/client/react";
import type { DesktopCloudComputerActInput } from "@opensteer/protocol/desktop";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import { useAppForeground } from "../ui/foreground.js";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Alert, AppState } from "react-native";
import { isMacHomeRow } from "../client/deployment-rows.js";
import { holdForCloudSettings, openCloudSettings, resetToDeployment } from "../navigation-ref.js";
import { useCopy } from "../ui/copy-mark.js";
import { useMobileClient, useMobileState } from "../ui/mobile-client-context.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type {
  NativeSettingsRow,
  NativeSettingsSection,
  NativeSettingsFooter,
} from "./native-settings-page.types.js";
import { linuxWorkspaceSection, sameWorkerAccess } from "./linux-workspace.js";
import { addressDetail } from "../ui/sentence-parts.js";

type WorkspaceAction = Extract<DesktopCloudComputerActInput, { action: "workspace" }>;
/**
 * Opensteer Cloud Computer on the phone. Checkout and billing happen on the Opensteer
 * website, never from inside this app: it shows the website's address to open in a browser,
 * no purchase button, and no price while `phoneShowsCloudComputerPrice` is false. While
 * `phoneOffersCloudComputer` is false it names no website, renewal or payment at all: a Home
 * already on a Cloud Computer shows its status and power, and a deleted one only that it is gone.
 */
export function CloudComputerScreen(): ReactNode {
  const state = useMobileState();
  const owner = state.account.account.identity;
  // A sheet, copied value or typed confirmation belongs to just one person,
  // even when an external destination keeps the navigator mounted.
  return <ComputerForOwner key={JSON.stringify([owner?.issuer, owner?.subject])} state={state} />;
}

function ComputerForOwner({ state }: { readonly state: ReturnType<typeof useMobileState> }) {
  const client = useMobileClient();
  const { account, rows, selection } = state;
  const navigation = useNavigation();
  const store = useCloudComputerStore(client.cloudComputers);
  const cloud = useCloudComputerSettings(
    client.cloudComputers,
    () => AppState.currentState === "active" && navigation.isFocused(),
  );
  const { copy, copied } = useCopy();
  const [deleting, setDeleting] = useState<CloudComputerDetail | null>(null);
  const [typed, setTyped] = useState("");
  const [workspaceAction, setWorkspaceAction] = useState(false);
  const [opening, setOpening] = useState(false);
  const cancelOpen = useRef<(() => void) | null>(null);
  const refresh = cloud.refresh;
  const computer = cloud.screen.kind === "computer" ? cloud.screen.computer : null;
  const workspace = computer?.workspace;
  // A move keeps the Home's ID and Connect address. Wait for the directory
  // to replace the former Mac before opening the Cloud Computer.
  const listedId = computer?.address
    ? (rows.find((row) => row.deploymentId === computer.deploymentId && !isMacHomeRow(row))
        ?.deploymentId ?? null)
    : null;
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const { cloudSpace, diskSupportAddress } = useProblemReport(
    listedId && listedId === selection.deploymentId ? selection.hostClient : null,
    focused && foreground,
  );
  const support = useCopy({
    onFailure: () =>
      Alert.alert("Copy unavailable", "You can find the support address in the disk warning."),
  });
  useLayoutEffect(() => () => cancelOpen.current?.(), [computer?.id, listedId]);
  // A native confirmation can outlive a refresh, even when only the Home's support
  // or worker count changed and the workspace revision is still the same.
  const latest = useRef<{
    computer: CloudComputerDetail;
    listedId: string | null;
    pending: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    latest.current = computer ? { computer, listedId, pending: !!cloud.pending } : null;
    return () => {
      latest.current = null;
    };
  }, [computer, listedId, cloud.pending]);
  // Coming back to the app, from the website or anywhere else, reads the status again.
  useEffect(() => {
    if (!refresh) return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && navigation.isFocused()) void refresh();
    });
    // A child screen can cover Settings for the entire time the app is away.
    // Stopped and unconfigured workspaces have no status timer to catch up.
    const unsubscribe = navigation.addListener("focus", () => {
      if (AppState.currentState === "active") store?.checkSettings();
    });
    const blur = navigation.addListener("blur", () => cancelOpen.current?.());
    return () => {
      subscription.remove();
      unsubscribe();
      blur();
    };
  }, [navigation, refresh, store]);
  const directory = useCloudComputerDirectory(
    client,
    account.account.status === "signed-in" ? account.account.identity : null,
    computer?.address && !listedId ? computer.deploymentId : null,
  );
  const transferFrom = computer?.transferFrom;
  const open = async (deploymentId: string, then: "home" | "agents" | "ai") => {
    const current = () =>
      navigation.isFocused() &&
      latest.current?.listedId === deploymentId &&
      latest.current.computer.id === computer?.id &&
      (then !== "ai" ||
        (latest.current.computer.personalLinux && latest.current.computer.status.tone === "good"));
    if (cancelOpen.current || !current()) return;
    const release = then === "home" ? null : holdForCloudSettings(deploymentId);
    const finish = () => {
      if (cancelOpen.current !== finish) return;
      cancelOpen.current = null;
      release?.();
      setOpening(false);
    };
    cancelOpen.current = finish;
    setOpening(true);
    try {
      await client.openDeployment(deploymentId);
      if (
        cancelOpen.current !== finish ||
        !current() ||
        client.getSnapshot().selection.deploymentId !== deploymentId
      )
        return;
      if (then === "home") resetToDeployment(deploymentId);
      else openCloudSettings(deploymentId, then === "ai" ? "SettingsAI" : "SettingsExternalAgents");
    } catch {
      if (cancelOpen.current === finish && current() && AppState.currentState === "active")
        Alert.alert(
          "Couldn’t open your Cloud Computer",
          "Check your connection and sign-in, then try again.",
        );
    } finally {
      finish();
    }
  };
  const act = (input: DesktopCloudComputerActInput) => {
    setWorkspaceAction(input.action === "workspace");
    void cloud.act?.(input);
  };
  const onWorkspace = (input: WorkspaceAction) => {
    const current = latest.current;
    if (!current || current.pending || current.computer.id !== input.id || !navigation.isFocused())
      return;
    const linux = current.computer.workspace;
    const change = input.request.change;
    const { kind } = change;
    if (
      !workspace ||
      !linux ||
      linux.revision !== input.request.revision ||
      linux.state !== workspace.state ||
      ((kind === "start" || kind === "stop") &&
        (linux.noMachine !== workspace.noMachine ||
          linux.trafficToday?.rest !== workspace.trafficToday?.rest)) ||
      (kind === "allow-workers" && AppState.currentState !== "active") ||
      (kind === "ssh-wake" &&
        (AppState.currentState !== "active" ||
          !linux.sshWake ||
          linux.sshWake.revision !== change.accessRevision ||
          linux.sshWake.origin !== workspace.sshWake?.origin ||
          !linux.sshWake.grants.some(
            (grant) =>
              grant.fingerprint === change.fingerprint &&
              workspace.sshWake?.grants.some((old) => old.id === grant.id),
          ))) ||
      (kind === "connect" &&
        (linux.connectionPendingUpdate || linux.device !== workspace.device)) ||
      ((kind === "resize" || kind === "keep-size") &&
        (linux.plan?.size?.next?.memoryGiB ?? linux.size?.next?.memoryGiB) !==
          (workspace.plan?.size?.next?.memoryGiB ?? workspace.size?.next?.memoryGiB)) ||
      (kind === "stop" &&
        (linux.autoWake !== workspace.autoWake ||
          (current.computer.personalLinux && AppState.currentState !== "active"))) ||
      ((kind === "allow-workers" || kind === "stop-workers") &&
        (current.computer.personalLinux !== computer?.personalLinux ||
          !sameWorkerAccess(workspace, linux)))
    ) {
      Alert.alert(
        current.computer.personalLinux ? "Computer changed" : "Linux changed",
        "Check the latest status before trying again.",
      );
      return;
    }
    act(input);
  };
  const sections = cloudComputerSections({
    screen: cloud.screen,
    cloudSpace,
    supportLink: diskSupportAddress
      ? {
          label: support.copied ? cloudWords("cloud.copied") : "Copy support address",
          onPress: () => void support.copy(diskSupportAddress),
        }
      : null,
    pending: cloud.pending,
    actionFailure: cloud.actionFailure,
    workspaceAction,
    onWorkspace,
    portalOrigin: client.portalOrigin,
    copied,
    onCopy: (text) => void copy(text),
    onRetry: () => {
      if (workspaceAction) cloud.dismissFailure?.();
      void refresh?.();
    },
    onSignIn: () => navigation.goBack(),
    onDone: () => navigation.goBack(),
    directory,
    onOpenDevices:
      transferFrom && transferFrom === selection.deploymentId
        ? () => navigation.navigate("SettingsDevices", { deploymentId: transferFrom })
        : null,
    opening,
    listed: (deploymentId) => deploymentId !== null && deploymentId === listedId,
    onOpen: (deploymentId) => void open(deploymentId, "home"),
    onSettings: (deploymentId, page) => void open(deploymentId, page),
    onSuspend: (computer) =>
      Alert.alert(cloudWords("cloud.suspend.title"), computer.suspendWarning, [
        { text: "Cancel", style: "cancel" },
        {
          text: cloudWords("cloud.suspend"),
          onPress: () => act({ action: "suspend", id: computer.id }),
        },
      ]),
    onResume: (computer) => act({ action: "resume", id: computer.id }),
    onDelete: (computer) => {
      setTyped("");
      setDeleting(computer);
    },
  });
  const confirming = deleting && deleting.id === computer?.id ? deleting : null;
  const remove = confirming ? cloudComputerDeleteInput(confirming.id, typed) : null;
  return (
    <>
      <NativeSettingsPage sections={sections} />
      {confirming === null ? null : (
        <NativeSettingsPage
          sheet={{ title: cloudWords("cloud.delete.title"), onClose: () => setDeleting(null) }}
          sections={[
            {
              key: "delete",
              title: "",
              rows: [
                ...(confirming.given
                  ? []
                  : [
                      {
                        key: "linux",
                        kind: "text" as const,
                        label: cloudComputerDeleteWarning(confirming),
                      },
                    ]),
                {
                  key: "word",
                  kind: "input",
                  label: cloudWords("cloud.delete.typeToConfirm"),
                  value: typed,
                  onChange: setTyped,
                },
                {
                  key: "confirm",
                  kind: "button",
                  label: cloudWords("cloud.delete.confirm"),
                  destructive: true,
                  disabled: remove === null,
                  onPress: () => {
                    if (!remove) return;
                    setDeleting(null);
                    act(remove);
                  },
                },
              ],
              footer: {
                text: cloudWords(
                  confirming.given
                    ? "cloud.delete.given"
                    : phoneOffersCloudComputer
                      ? "cloud.delete.details"
                      : "cloud.delete.app",
                ),
              },
            },
          ]}
        />
      )}
    </>
  );
}

/** Reasons that are about paying, which the phone leaves to the website while it offers none. */
const paymentReasons: ReadonlySet<CloudComputerDetail["reasonCode"]> = new Set([
  "cloud-computer-billing-problem",
  "cloud-computer-billing-web-only",
  "cloud-computer-checkout-complete",
  "cloud-computer-checkout-expired",
  "cloud-computer-checkout-in-progress",
  "cloud-computer-checkout-unavailable",
  "cloud-computer-sales-not-open",
]);

/**
 * The status page's reason and lapse. While the phone offers no Cloud Computer they name no
 * payment: a reason about paying is left out, a deletion waiting on the payment provider is only
 * being deleted, and a lapse keeps its day and what is lost.
 */
function statusWords(computer: CloudComputerDetail): readonly string[] {
  if (phoneOffersCloudComputer || computer.given)
    return [computer.status.reason, computer.lapse].filter(isWords);
  const reason =
    computer.reasonCode === "cloud-computer-deletion-pending"
      ? cloudWords("cloud.deleting.app")
      : paymentReasons.has(computer.reasonCode) && !computer.left
        ? null
        : computer.status.reason;
  const lapse =
    computer.lapseDeletesOn === null
      ? null
      : cloudWords(computer.left ? "cloud.left.kept.app" : "cloud.lapse.deletes.app", {
          date: computer.lapseDeletesOn,
        });
  return [reason, lapse].filter(isWords);
}

function isWords(text: string | null): text is string {
  return Boolean(text);
}

/**
 * The Account's setup steps, or one honest step when it reports none. "Payment confirmed" is the
 * website's step, which the phone doesn't name while it offers none.
 */
function preparationSteps(computer: CloudComputerDetail) {
  const steps = computer.steps?.filter((step) => phoneOffersCloudComputer || step.id !== "payment");
  return steps && steps.length > 0
    ? steps
    : [
        { label: cloudWords("cloud.step.machine"), state: "current" as const },
        { label: cloudWords("cloud.step.ready"), state: "pending" as const },
      ];
}

const points = [
  ["cloud.point.awake.title", "cloud.point.awake.detail"],
  ["cloud.point.ip.title", "cloud.point.ip.detail"],
  ["cloud.point.backup.title", "cloud.point.backup.detail"],
  ["cloud.point.mac.title", "cloud.point.mac.detail"],
] as const;

function whatItIs(personalLinux: boolean, browser = false): NativeSettingsSection {
  const shown = points.filter(([title]) => browser || title !== "cloud.point.ip.title");
  const features = personalLinux
    ? ([["cloud.personal.install", "cloud.personal.installDetail"], ...shown] as const)
    : shown;
  return {
    key: "points",
    title: "",
    rows: features.map(([title, detail]) => ({
      key: title,
      kind: "text",
      label: cloudWords(title),
      detail: cloudWords(detail),
    })),
  };
}

/** Without a browser there are no sites to sign in to on it. */
function changes(personalLinux: boolean, browser = false): NativeSettingsSection {
  return {
    key: "changes",
    title: cloudWords("cloud.changes.title"),
    rows: [
      {
        key: "changes",
        kind: "text",
        label: cloudWords(
          personalLinux || !browser ? "cloud.personal.changes" : "cloud.changes.detail",
        ),
      },
    ],
  };
}

/** The screen as Settings sections: pure, so each state is checked without a device. */
export function cloudComputerSections(props: {
  readonly screen: CloudScreen;
  readonly cloudSpace?: string | null;
  readonly supportLink: NativeSettingsFooter["link"];
  readonly pending: DesktopCloudComputerActInput["action"] | null;
  readonly actionFailure: string | null;
  readonly workspaceAction: boolean;
  readonly onWorkspace: (input: WorkspaceAction) => void;
  readonly portalOrigin: string | null;
  readonly copied: boolean;
  readonly onCopy: (text: string) => void;
  readonly onRetry: () => void;
  readonly onSignIn: () => void;
  readonly onDone: () => void;
  readonly directory: ReturnType<typeof useCloudComputerDirectory>;
  readonly onOpenDevices: (() => void) | null;
  readonly opening: boolean;
  readonly listed: (deploymentId: string | null) => boolean;
  readonly onOpen: (deploymentId: string) => void;
  readonly onSettings: (deploymentId: string, page: "agents" | "ai") => void;
  readonly onSuspend: (computer: CloudComputerDetail) => void;
  readonly onResume: (computer: CloudComputerDetail) => void;
  readonly onDelete: (computer: CloudComputerDetail) => void;
}): readonly NativeSettingsSection[] {
  const { screen } = props;
  const personalLinux =
    screen.kind === "offer"
      ? Boolean(screen.plan?.personalLinux)
      : "computer" in screen && Boolean(screen.computer.personalLinux);
  const lead: NativeSettingsSection = {
    key: "lead",
    title: "",
    rows: [],
    footer: {
      link: props.supportLink,
      text: [cloudWords(personalLinux ? "cloud.personal.lead" : "cloud.lead"), props.cloudSpace]
        .filter(Boolean)
        .join("\n\n"),
    },
  };
  const website = (page: "checkout" | "billing", text: string): NativeSettingsSection => {
    const url = props.portalOrigin ? cloudComputerWebsite(props.portalOrigin, page) : null;
    return {
      key: `website-${page}`,
      title: "",
      rows:
        url === null
          ? []
          : [
              {
                key: "address",
                kind: "status",
                tone: "neutral",
                label: cloudWords("cloud.checkoutWebAddress"),
                ...addressDetail(url),
              },
              {
                key: "copy",
                kind: "button",
                label: props.copied ? cloudWords("cloud.copied") : cloudWords("cloud.copy"),
                onPress: () => props.onCopy(url),
              },
            ],
      footer: { text },
    };
  };
  if (screen.kind === "loading")
    return [
      lead,
      {
        key: "loading",
        title: "",
        rows: [{ key: "placeholder", kind: "placeholder", label: cloudWords("cloud.loading") }],
      },
    ];
  if (screen.kind === "failed")
    return [
      lead,
      {
        key: "failed",
        title: "",
        rows:
          screen.failure.kind === "signed-out"
            ? [
                {
                  key: "sign-in",
                  kind: "button",
                  label: cloudWords("cloud.account.signIn"),
                  onPress: props.onSignIn,
                },
              ]
            : screen.failure.kind === "unavailable"
              ? []
              : [
                  {
                    key: "retry",
                    kind: "button",
                    label: cloudWords("cloud.tryAgain"),
                    onPress: props.onRetry,
                  },
                ],
        footer: {
          text: screen.failure.message,
          ...(screen.failure.kind === "unavailable" ? {} : { tone: "danger" as const }),
        },
      },
    ];
  // Nothing to set up from here while the phone offers none: only that it's gone, and a way back.
  if (screen.kind === "offer" && !phoneOffersCloudComputer)
    return [
      {
        key: screen.deleted ? "deleted" : "none",
        title: "",
        rows: [{ key: "done", kind: "button", label: "Done", onPress: props.onDone }],
        ...(screen.deleted
          ? {
              footer: {
                text: cloudWords(screen.deletedGiven ? "cloud.deleted.given" : "cloud.deleted"),
              },
            }
          : {}),
      },
    ];
  if (screen.kind === "offer")
    return [
      lead,
      ...(screen.deleted
        ? [
            {
              key: "deleted",
              title: "",
              rows: [],
              footer: {
                text: cloudWords(screen.deletedGiven ? "cloud.deleted.given" : "cloud.deleted"),
              },
            },
          ]
        : []),
      whatItIs(personalLinux, screen.plan?.browser),
      // A price only where the stores' rules allow it; "Not available yet" is not a price.
      ...(screen.plan && !phoneShowsCloudComputerPrice
        ? []
        : [
            {
              key: "price",
              title: "",
              rows: [
                {
                  key: "price",
                  kind: "text" as const,
                  label: screen.plan?.line ?? cloudWords("cloud.notForSale"),
                  detail: screen.plan
                    ? cloudWords("cloud.priceDetail")
                    : cloudWords("cloud.notForSaleDetail"),
                },
              ],
            },
          ]),
      changes(personalLinux, screen.plan?.browser),
      ...(screen.plan ? [website("checkout", cloudWords("cloud.checkoutWebDetail"))] : []),
    ];
  if (screen.kind === "preparing")
    return [
      lead,
      {
        key: "preparing",
        title: "",
        rows: [
          {
            key: "status",
            kind: "status",
            tone: "neutral",
            label: cloudWords("cloud.preparing.title"),
            steps: preparationSteps(screen.computer),
          },
        ],
        footer: {
          text: `${cloudWords("cloud.step.machineDetail")} ${cloudWords("cloud.preparing.footer")}`,
        },
      },
      changes(personalLinux, true),
    ];
  const { computer } = screen;
  const busy = props.pending !== null;
  const address = computer.address;
  const said = statusWords(computer);
  const trafficNotice = personalLinux ? computer.workspace?.trafficNotice : undefined;
  const sections: NativeSettingsSection[] = [lead];
  const folderWarning = sharedFolderWarning(computer.workspace?.sharedFolder);
  if (folderWarning) {
    sections.push({
      key: "shared-folder",
      title: "",
      rows: [
        {
          key: "warning",
          kind: "status",
          tone: "attention",
          label: "Shared folder",
          detail: folderWarning,
        },
      ],
    });
  }
  if (address !== null) {
    const { deploymentId } = computer;
    const listed = props.listed(deploymentId);
    const { directory } = props;
    sections.push({
      key: "ready",
      title: "",
      rows: [
        {
          key: "open",
          kind: "button",
          label: cloudWords(personalLinux ? "cloud.personal.open" : "cloud.ready.open"),
          ...addressDetail(computer.host ?? address),
          disabled: !listed || props.opening,
          onPress: () => {
            if (deploymentId) props.onOpen(deploymentId);
          },
        },
        ...(!personalLinux || computer.status.tone === "good"
          ? [
              {
                key: personalLinux ? "ai" : "agents",
                kind: "button" as const,
                label: cloudWords(personalLinux ? "cloud.personal.ai" : "cloud.ready.reconnect"),
                opens: true,
                disabled: !listed || props.opening,
                onPress: () => {
                  if (deploymentId) props.onSettings(deploymentId, personalLinux ? "ai" : "agents");
                },
              },
            ]
          : []),
        ...(directory || !deploymentId
          ? [
              {
                key: "refresh-list",
                kind: "button" as const,
                label: directory?.label ?? "Check status",
                disabled: directory?.pending ?? false,
                onPress: directory?.retry ?? props.onRetry,
              },
            ]
          : []),
      ],
      ...(listed
        ? {}
        : { footer: { text: directory?.detail ?? cloudWords("cloud.ready.notListed") } }),
    });
  }
  sections.push({
    key: "status",
    title: cloudWords("cloud.status.title"),
    rows: [
      {
        key: "status",
        kind: "status",
        tone: computer.status.tone,
        label: computer.status.label,
        ...(address === null ? {} : addressDetail(address)),
      },
      ...(trafficNotice
        ? [{ key: "traffic", kind: "text" as const, role: "note" as const, label: trafficNotice }]
        : []),
      ...(props.onOpenDevices
        ? [
            {
              key: "devices",
              kind: "button" as const,
              opens: true,
              label: "Open Devices",
              onPress: props.onOpenDevices,
            },
          ]
        : []),
      ...(computer.transferFrom ||
      (personalLinux && computer.address && computer.status.tone !== "good")
        ? [
            {
              key: "check-status",
              kind: "button" as const,
              label: "Check status",
              disabled: busy,
              onPress: props.onRetry,
            },
          ]
        : []),
      ...(address === null
        ? []
        : [
            {
              key: "copy",
              kind: "button" as const,
              label: props.copied ? cloudWords("cloud.copied") : cloudWords("cloud.copy"),
              onPress: () => props.onCopy(address),
            },
          ]),
      ...(computer.browserIp
        ? [
            {
              key: "ip",
              kind: "text" as const,
              label: `${cloudWords("cloud.ip.title")} · ${computer.browserIp.label}`,
              detail: computer.browserIp.detail,
            },
          ]
        : []),
      ...(computer.region
        ? [
            {
              key: "region",
              kind: "text" as const,
              label: cloudWords("cloud.region"),
              detail: computer.region,
            },
          ]
        : []),
    ],
    ...(said.length > 0 ? { footer: { text: said.join(" ") } } : {}),
  });
  const workspaceFailure = computer.workspace && props.workspaceAction && props.actionFailure;
  if (computer.workspace && !(personalLinux && computer.workspace.state === "available")) {
    sections.push({
      ...linuxWorkspaceSection(
        computer.workspace,
        busy,
        (request) => props.onWorkspace({ action: "workspace", id: computer.id, request }),
        personalLinux,
        Boolean(computer.given),
        Boolean(computer.silent),
      ),
      ...(workspaceFailure
        ? {
            footer: {
              text: workspaceFailure,
              tone: "danger" as const,
              link: { label: "Refresh", onPress: props.onRetry },
            },
          }
        : {}),
    });
  }
  if (!computer.given) {
    sections.push({
      key: "plan",
      title: cloudWords("cloud.plan.title"),
      rows: [
        {
          key: "plan",
          kind: "text",
          label: phoneShowsCloudComputerPrice ? screen.plan.line : screen.plan.name,
          ...(phoneOffersCloudComputer && computer.renews ? { detail: computer.renews } : {}),
        },
      ],
    });
    if (phoneOffersCloudComputer) {
      sections.push(
        computer.canResubscribe
          ? website("checkout", cloudWords("cloud.plan.restartDetail"))
          : website("billing", cloudWords("cloud.plan.manageWeb")),
      );
    }
  }
  const power: NativeSettingsRow[] = [];
  if (computer.canSuspend)
    power.push({
      key: "suspend",
      kind: "button",
      label:
        props.pending === "suspend" ? cloudWords("cloud.suspending") : cloudWords("cloud.suspend"),
      detail: cloudComputerSuspendDetail(computer.workspace, personalLinux),
      disabled: busy,
      onPress: () => props.onSuspend(computer),
    });
  if (computer.canResume)
    power.push({
      key: "resume",
      kind: "button",
      label: props.pending === "resume" ? cloudWords("cloud.resuming") : cloudWords("cloud.resume"),
      disabled: busy,
      onPress: () => props.onResume(computer),
    });
  if (computer.canDelete)
    power.push({
      key: "delete",
      kind: "button",
      label: props.pending === "delete" ? cloudWords("cloud.deleting") : cloudWords("cloud.delete"),
      destructive: true,
      disabled: busy,
      onPress: () => props.onDelete(computer),
    });
  sections.push({
    key: "power",
    title: "",
    rows: power,
    ...(props.actionFailure && !workspaceFailure
      ? { footer: { text: props.actionFailure, tone: "danger" as const } }
      : {}),
  });
  return sections;
}
