import {
  useCompanyCommands,
  useCompanyJoining,
  useCompanyRead,
  companyFinishOn,
  companyPageView,
  companyWords,
  type CompanyMark,
} from "@opensteer/client/company";
import type { HostClient } from "@opensteer/client/host";
import { useMinuteClock } from "@opensteer/client/react";
import type { CompanyState } from "@opensteer/protocol";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useEffect, type ReactNode } from "react";
import { AccessibilityInfo, Alert, Linking } from "react-native";
import { DeploymentGate, useAttachedHost } from "../screens/deployment-gate.js";
import { NativeSettingsPage } from "../screens/native-settings-page.js";
import type {
  NativeSettingsRow,
  NativeSettingsSection,
  NativeSettingsTone,
} from "../screens/native-settings-page.types.js";

/** The company's page opens in the phone's own browser. */
export const openSystemBrowser = () => ({
  launch: async (url: string) => void (await Linking.openURL(url)),
});

/** Reads a refusal aloud as it appears, after whatever is being read. */
export function useRefusalSpoken(refusal: string | null): void {
  useEffect(() => {
    if (refusal === null) return;
    AccessibilityInfo.announceForAccessibilityWithOptions(refusal, { queue: true });
  }, [refusal]);
}

/** Settings › Company on the phone: the one this Opensteer works for, and joining it again. */
export function SettingsCompanyScreen({
  route,
}: StaticScreenProps<{ readonly deploymentId: string }>): ReactNode {
  const { deploymentId } = route.params;
  const hostClient = useAttachedHost(deploymentId);
  return hostClient ? (
    <CompanySettings deploymentId={deploymentId} hostClient={hostClient} key={deploymentId} />
  ) : (
    <DeploymentGate deploymentId={deploymentId} />
  );
}

function CompanySettings(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
}): ReactNode {
  const read = useCompanyRead(props.hostClient);
  const { company } = read;
  const navigation = useNavigation();
  // Left, or gone meanwhile: there is no such page without one.
  useEffect(() => {
    if (company === null) navigation.goBack();
  }, [company, navigation]);
  if (!company?.server || !read.joining)
    return company ? (
      <CompanyPage
        {...props}
        company={company}
        onJoinAgain={read.joinAgain}
        refresh={read.refresh}
      />
    ) : null;
  return (
    <JoinCompany
      company={company}
      finishOn={read.finishOn}
      hostClient={props.hostClient}
      onDone={read.joined}
      server={company.server}
    />
  );
}

const text = (key: string, label: string, detail?: string | null): NativeSettingsRow => ({
  key,
  kind: "text",
  label,
  ...(detail ? { detail } : {}),
});
const button = (
  key: string,
  label: string,
  onPress: () => void,
  more: Partial<Extract<NativeSettingsRow, { kind: "button" }>> = {},
): NativeSettingsRow => ({ key, kind: "button", label, onPress, ...more });
/** A section, or none without a row. */
const section = (
  key: string,
  rows: readonly NativeSettingsRow[],
  { title = "", ...footer }: { title?: string; text?: string | null; tone?: "danger" } = {},
): readonly NativeSettingsSection[] => {
  const { text } = footer;
  return rows.length === 0
    ? []
    : [{ key, title, rows, ...(text ? { footer: { ...footer, text } } : {}) }];
};

const tones: Record<CompanyMark["tone"], NativeSettingsTone> = {
  ok: "good",
  warn: "attention",
  bad: "bad",
  off: "neutral",
};

function CompanyPage(props: {
  readonly company: CompanyState;
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly onJoinAgain: () => void;
  readonly refresh: () => void;
}): ReactNode {
  const { deploymentId } = props;
  const navigation = useNavigation();
  const view = companyPageView(props.company, new Date(useMinuteClock(true)));
  const { check, error, leave, pending } = useCompanyCommands(props.hostClient, props.refresh);
  const { action, headings, help, inForce, keeps, leave: out } = view;
  const disabled = pending !== null;
  const askToLeave = ({ confirm, words }: NonNullable<typeof out>) =>
    confirm
      ? Alert.alert(confirm.title, confirm.lines.join(" "), [
          { style: "cancel", text: companyWords.cancel },
          { style: "destructive", text: confirm.press, onPress: () => leave(words) },
        ])
      : leave(words);
  const status: NativeSettingsRow = {
    key: "status",
    kind: "status",
    tone: tones[view.mark.tone],
    label: view.mark.label,
    ...(view.detail ? { detail: view.detail } : {}),
  };
  const gives = view.gives.map(({ detail, id, key, kind, mark, name }) =>
    mark === null
      ? text(key, name, detail)
      : button(
          key,
          name,
          () => {
            if (id === null) return;
            if (kind === "plugin")
              navigation.navigate("PluginDetail", { deploymentId, pluginId: id });
            else navigation.navigate("SettingsAI", { deploymentId });
          },
          {
            ...(detail ? { detail } : {}),
            value: mark.label,
            opens: id !== null,
            disabled: id === null,
            ...(mark.tone === "warn" || mark.tone === "bad" ? { tone: "attention" } : {}),
          },
        ),
  );
  const sections = [
    ...section(
      "status",
      [
        status,
        ...view.facts.map(({ label, value }) => text(label, label, value)),
        ...(action === null
          ? []
          : [
              button(
                "action",
                action === "join"
                  ? companyWords.joinAgain
                  : pending === "check"
                    ? companyWords.checking
                    : companyWords.checkNow,
                action === "join" ? props.onJoinAgain : check,
                { disabled },
              ),
            ]),
      ],
      { text: error, tone: "danger" },
    ),
    ...(inForce
      ? [
          ...section("gives", gives, { title: headings.gives }),
          ...section(
            "limits",
            view.limits.map((limit) => text(limit, limit)),
            { title: headings.limits },
          ),
          ...section(
            "sees",
            view.sees.map((seen) => text(seen, seen)),
            { title: headings.sees },
          ),
        ]
      : []),
    ...section(
      "leave",
      out
        ? [
            button(
              "leave",
              pending === "leave" ? companyWords.leaving : `${out.title}${out.confirm ? "…" : ""}`,
              () => askToLeave(out),
              { destructive: out.confirm !== null, disabled },
            ),
          ]
        : [],
    ),
    ...section(
      "help",
      help
        ? [
            button(
              "help",
              help.label,
              () => void Linking.openURL(help.url).catch(() => undefined),
              { symbol: "questionmark.circle" },
            ),
          ]
        : keeps
          ? [text("keeps", keeps)]
          : [],
      { text: help ? keeps : null },
    ),
  ];
  return <NativeSettingsPage sections={sections} />;
}

/** Joining again: the address, what the company can do here, and only then the browser. */
function JoinCompany(props: {
  readonly company: CompanyState;
  readonly server: string;
  readonly finishOn: string | null | undefined;
  readonly hostClient: HostClient;
  readonly onDone: () => void;
}): ReactNode {
  const { company, finishOn, onDone, server } = props;
  const join = useCompanyJoining(props.hostClient, {
    company,
    finishOn,
    server,
    open: openSystemBrowser,
    onJoined: onDone,
  });
  useRefusalSpoken(join.error);
  const { waiting } = join;
  if (waiting)
    return (
      <NativeSettingsPage
        sections={section("waiting", [
          {
            key: "waiting",
            kind: "status",
            tone: "neutral",
            label: companyWords.browserTitle,
            detail: waiting.detail,
          },
          button("again", companyWords.openAgain, waiting.again),
          button("cancel", companyWords.cancel, join.cancel),
        ])}
      />
    );
  const facts = join.facts.map(({ key, text }): NativeSettingsRow => ({
    key,
    kind: "text",
    label: text,
    role: "note",
  }));
  const next: NativeSettingsRow = {
    key: "continue",
    kind: "primary",
    label: join.label,
    disabled: !join.ready,
    onPress: join.submit,
  };
  const cancel = button("cancel", companyWords.cancel, onDone);
  return (
    <NativeSettingsPage
      sections={[
        ...section("server", [
          text("server", companyWords.joinField, server),
          ...(finishOn ? [text("elsewhere", companyFinishOn(finishOn))] : []),
        ]),
        // Why it was refused stands right above what was pressed.
        ...section("facts", facts, { text: join.error, tone: "danger" }),
        ...section("continue", finishOn ? [cancel] : [next, cancel]),
      ]}
    />
  );
}
