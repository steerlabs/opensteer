import { phoneOffersCloudComputer } from "../computers/cloud-computer-offer.js";
import { phoneShowsCloudComputerPrice } from "./cloud-computer-entry.js";
import {
  cloudComputerDeleteInput,
  cloudComputerWebsite,
  cloudWords,
  type CloudComputerDetail,
  type CloudComputerScreen as CloudScreen,
} from "@opensteer/client/computers";
import { useCloudComputer } from "@opensteer/client/react";
import type { DesktopCloudComputerActInput } from "@opensteer/protocol/desktop";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useState, type ReactNode } from "react";
import { Alert, AppState } from "react-native";
import { resetToDeployment } from "../navigation-ref.js";
import { useCopy } from "../ui/copy-mark.js";
import { useMobileClient, useMobileState } from "../ui/mobile-client-context.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";
import { addressDetail } from "../ui/sentence-parts.js";

/**
 * Opensteer Cloud Computer on the phone. Checkout and billing happen on the Opensteer
 * website, never from inside this app: it shows the website's address to open in a browser,
 * no purchase button, and no price while `phoneShowsCloudComputerPrice` is false. While
 * `phoneOffersCloudComputer` is false it names no website, renewal or payment at all: a Home
 * already on a Cloud Computer shows its status and power, and a deleted one only that it is gone.
 */
export function CloudComputerScreen(): ReactNode {
  const client = useMobileClient();
  const { rows } = useMobileState();
  const navigation = useNavigation();
  const cloud = useCloudComputer(client.cloudComputers);
  const { copy, copied } = useCopy();
  const [deleting, setDeleting] = useState<CloudComputerDetail | null>(null);
  const [typed, setTyped] = useState("");
  const refresh = cloud.refresh;
  // Coming back to the app, from the website or anywhere else, reads the status again.
  useEffect(() => {
    if (!refresh) return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void refresh();
    });
    return () => subscription.remove();
  }, [refresh]);
  // The Account names the Home it pinned; until it has, the Home isn't listed yet.
  const listed = (deploymentId: string | null) =>
    deploymentId === null ? null : (rows.find((row) => row.deploymentId === deploymentId) ?? null);
  const open = (deploymentId: string, then: "home" | "agents") => {
    const row = listed(deploymentId);
    if (!row) return;
    void client.openDeployment(row.deploymentId).then(() => {
      if (then === "home") resetToDeployment(row.deploymentId);
      else navigation.navigate("SettingsExternalAgents", { deploymentId: row.deploymentId });
    });
  };
  const act = (input: DesktopCloudComputerActInput) => void cloud.act?.(input);
  const sections = cloudComputerSections({
    screen: cloud.screen,
    pending: cloud.pending,
    actionFailure: cloud.actionFailure,
    portalOrigin: client.portalOrigin,
    copied,
    onCopy: (text) => void copy(text),
    onRetry: () => void refresh?.(),
    onSignIn: () => navigation.goBack(),
    onDone: () => navigation.goBack(),
    listed: (deploymentId) => listed(deploymentId) !== null,
    onOpen: (deploymentId) => open(deploymentId, "home"),
    onAgents: (deploymentId) => open(deploymentId, "agents"),
    onSuspend: (computer) =>
      Alert.alert(cloudWords("cloud.suspend.title"), cloudWords("cloud.suspend.body"), [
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
  const remove = deleting ? cloudComputerDeleteInput(deleting.id, typed) : null;
  return (
    <>
      <NativeSettingsPage sections={sections} />
      {deleting === null ? null : (
        <NativeSettingsPage
          sheet={{ title: cloudWords("cloud.delete.title"), onClose: () => setDeleting(null) }}
          sections={[
            {
              key: "delete",
              title: "",
              rows: [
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
                  phoneOffersCloudComputer ? "cloud.delete.body" : "cloud.delete.app",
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
  if (phoneOffersCloudComputer) return [computer.status.reason, computer.lapse].filter(isWords);
  const reason =
    computer.reasonCode === "cloud-computer-deletion-pending"
      ? cloudWords("cloud.deleting.app")
      : paymentReasons.has(computer.reasonCode)
        ? null
        : computer.status.reason;
  const lapse =
    computer.lapseDeletesOn === null
      ? null
      : cloudWords("cloud.lapse.deletes.app", { date: computer.lapseDeletesOn });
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

function whatItIs(): NativeSettingsSection {
  return {
    key: "points",
    title: "",
    rows: points.map(([title, detail]) => ({
      key: title,
      kind: "text",
      label: cloudWords(title),
      detail: cloudWords(detail),
    })),
  };
}

function changes(): NativeSettingsSection {
  return {
    key: "changes",
    title: cloudWords("cloud.changes.title"),
    rows: [{ key: "changes", kind: "text", label: cloudWords("cloud.changes.detail") }],
  };
}

/** The screen as Settings sections: pure, so each state is checked without a device. */
export function cloudComputerSections(props: {
  readonly screen: CloudScreen;
  readonly pending: "suspend" | "resume" | "delete" | null;
  readonly actionFailure: string | null;
  readonly portalOrigin: string | null;
  readonly copied: boolean;
  readonly onCopy: (text: string) => void;
  readonly onRetry: () => void;
  readonly onSignIn: () => void;
  readonly onDone: () => void;
  readonly listed: (deploymentId: string | null) => boolean;
  readonly onOpen: (deploymentId: string) => void;
  readonly onAgents: (deploymentId: string) => void;
  readonly onSuspend: (computer: CloudComputerDetail) => void;
  readonly onResume: (computer: CloudComputerDetail) => void;
  readonly onDelete: (computer: CloudComputerDetail) => void;
}): readonly NativeSettingsSection[] {
  const { screen } = props;
  const lead: NativeSettingsSection = {
    key: "lead",
    title: "",
    rows: [],
    footer: { text: cloudWords("cloud.lead") },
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
        ...(screen.deleted ? { footer: { text: cloudWords("cloud.deleted") } } : {}),
      },
    ];
  if (screen.kind === "offer")
    return [
      lead,
      ...(screen.deleted
        ? [{ key: "deleted", title: "", rows: [], footer: { text: cloudWords("cloud.deleted") } }]
        : []),
      whatItIs(),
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
      changes(),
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
      changes(),
    ];
  const { computer } = screen;
  const busy = props.pending !== null;
  const address = computer.address;
  const said = statusWords(computer);
  const sections: NativeSettingsSection[] = [lead];
  if (address !== null) {
    const { deploymentId } = computer;
    const listed = props.listed(deploymentId);
    sections.push({
      key: "ready",
      title: "",
      rows: [
        {
          key: "open",
          kind: "button",
          label: cloudWords("cloud.ready.open"),
          ...addressDetail(computer.host ?? address),
          disabled: !listed,
          onPress: () => {
            if (deploymentId) props.onOpen(deploymentId);
          },
        },
        {
          key: "agents",
          kind: "button",
          label: cloudWords("cloud.ready.reconnect"),
          opens: true,
          disabled: !listed,
          onPress: () => {
            if (deploymentId) props.onAgents(deploymentId);
          },
        },
      ],
      ...(listed ? {} : { footer: { text: cloudWords("cloud.ready.notListed") } }),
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
      {
        key: "ip",
        kind: "text",
        label: `${cloudWords("cloud.ip.title")} · ${computer.browserIp.label}`,
        detail: computer.browserIp.detail,
      },
      ...(computer.browserAddress
        ? [
            {
              key: "browser-address",
              kind: "text" as const,
              label: cloudWords("cloud.ip.address"),
              ...addressDetail(computer.browserAddress),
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
  if (phoneOffersCloudComputer)
    sections.push(website("billing", cloudWords("cloud.plan.manageWeb")));
  const power: NativeSettingsRow[] = [];
  if (computer.canSuspend)
    power.push({
      key: "suspend",
      kind: "button",
      label:
        props.pending === "suspend" ? cloudWords("cloud.suspending") : cloudWords("cloud.suspend"),
      detail: cloudWords("cloud.suspend.detail"),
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
    ...(props.actionFailure
      ? { footer: { text: props.actionFailure, tone: "danger" as const } }
      : {}),
  });
  return sections;
}
