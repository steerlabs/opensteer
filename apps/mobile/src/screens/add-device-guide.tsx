import { iphoneSetupNeeds, iphoneSetupOnMacSteps } from "@opensteer/client/integrations";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { space } from "../theme.js";
import { AddressSentence } from "../ui/address-text.js";
import { AppText, SecondaryButton, SectionLabel } from "../ui/primitives.js";
import { plainSentence, type SentencePart } from "../ui/sentence-parts.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";

/**
 * What Add a device says, by the thing being added. It is drawn inside the sheet's own scroll
 * view, as the sheet's other content is, so its first title sits under the sheet's header and
 * its last row scrolls into reach at every text size.
 */
export function addDeviceGuideSections(input: {
  readonly onConnectSomethingElse: () => void;
  readonly mac: {
    /** The name the Mac app lists this Home by, and asks to connect to. */
    readonly homeName: string;
    /** The Opensteer account's site, when this Home has one: it links to the Mac app. */
    readonly portalOrigin: string | null;
    /** The Home's own HTTPS address when it is a networked Home with no Account portal. */
    readonly publicOrigin?: string | null;
    readonly onShareLink: (link: string) => void;
  };
}): readonly NativeSettingsSection[] {
  return [
    {
      key: "mac",
      title: "A Mac",
      rows: macRows(input.mac),
    },
    {
      key: "add-phone",
      title: "A phone",
      rows: [
        {
          key: "instructions",
          kind: "text",
          label: "Get the Opensteer app on the phone and sign in with the same Opensteer account.",
        },
      ],
    },
    {
      key: "chrome",
      title: "Chrome",
      rows: [
        {
          key: "instructions",
          kind: "text",
          label:
            "To use your Chrome sign-ins, connect Chrome in Opensteer on your Mac under Settings › Chrome.",
        },
      ],
    },
    {
      key: "iphone-screen",
      title: "iPhone screen control",
      rows: [
        {
          key: "instructions",
          kind: "text",
          label:
            "Your agent sees and controls an iPhone’s screen through one of your Macs, plugged in or on the same Wi‑Fi. Setup happens in Opensteer on that Mac.",
        },
      ],
    },
    {
      key: "iphone-screen-needs",
      title: "You’ll need",
      rows: iphoneSetupNeeds.map((need) => ({
        key: need.id,
        kind: "text" as const,
        label: need.title,
        detail: need.detail,
      })),
    },
    {
      key: "iphone-screen-steps",
      title: "On your Mac",
      rows: iphoneSetupOnMacSteps.map((step, index) => ({
        key: `step-${index}`,
        kind: "text" as const,
        label: `${index + 1}. ${step}`,
      })),
    },
    {
      key: "agent-phone",
      title: "A phone only agents use",
      rows: [
        {
          key: "instructions",
          kind: "text",
          label:
            "Plug a spare Android phone into one of your Macs by USB. Open Devices there, choose Add device, then Add a phone only agents use.",
        },
      ],
    },
    {
      key: "server",
      title: "Linux computer",
      rows: [
        {
          key: "instructions",
          kind: "text",
          label: "Create a command above, then run it on the Linux computer you want to add.",
        },
      ],
    },
    {
      key: "other",
      title: "Something else",
      rows: [
        {
          key: "instructions",
          kind: "text",
          label:
            "A TV, speaker, light or anything else on your network. An agent sets it up in a new task.",
        },
        {
          key: "connect",
          kind: "button",
          label: "Connect something else",
          onPress: input.onConnectSomethingElse,
        },
      ],
    },
  ];
}

/**
 * Adding a Mac, in the order a person does it. With an Opensteer account behind this Home, the
 * app comes from the account's download page (`/mac`), sent to the Mac from here, and signing in
 * there opens this Home: choosing Connect makes the Mac one of the devices. Without an Account
 * portal, a networked Home is opened directly at its own address.
 */
function macRows(mac: {
  readonly homeName: string;
  readonly portalOrigin: string | null;
  readonly publicOrigin?: string | null;
  readonly onShareLink: (link: string) => void;
}): readonly NativeSettingsRow[] {
  if (mac.portalOrigin === null) {
    if (mac.publicOrigin) {
      const labelParts: readonly SentencePart[] = [
        "Open ",
        { address: mac.publicOrigin },
        " on that Mac and sign in.",
      ];
      return [
        {
          key: "no-portal",
          kind: "text" as const,
          label: plainSentence(labelParts),
          labelParts,
        },
      ];
    }
    return [
      {
        key: "no-portal",
        kind: "text" as const,
        label: "Adding another Mac requires an Opensteer account.",
      },
    ];
  }
  const install = {
    key: "install",
    kind: "text" as const,
    label: "1. Install Opensteer on the Mac.",
  };
  const link = new URL("/mac", mac.portalOrigin).toString();
  return [
    install,
    {
      key: "link",
      kind: "button",
      label: "Send me the Mac download",
      onPress: () => mac.onShareLink(link),
    },
    { key: "sign-in", kind: "text", label: "2. Sign in with the same Opensteer account." },
    {
      key: "connect",
      kind: "text",
      label: `3. Open ${mac.homeName} there and choose Connect. You choose what your agent can use on the Mac.`,
    },
  ];
}

export function AddDeviceGuide(props: {
  readonly sections: readonly NativeSettingsSection[];
}): ReactNode {
  return (
    <View style={styles.guide}>
      {props.sections.map((section) => (
        <View key={section.key} style={styles.section}>
          {section.title ? <SectionLabel>{section.title}</SectionLabel> : null}
          {section.rows.map((row) => (
            <GuideRow key={row.key} row={row} />
          ))}
        </View>
      ))}
    </View>
  );
}

function GuideRow(props: { readonly row: NativeSettingsRow }): ReactNode {
  const { row } = props;
  if (row.kind === "button") return <SecondaryButton label={row.label} onPress={row.onPress} />;
  return (
    <View style={styles.row}>
      {"labelParts" in row && row.labelParts ? (
        <AddressSentence parts={row.labelParts} role="body" />
      ) : (
        <AppText role="body">{row.label}</AppText>
      )}
      {"detail" in row && row.detail ? (
        <AppText role="secondary" tone="muted">
          {row.detail}
        </AppText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  guide: { gap: space[24] },
  row: { gap: space[4] },
  section: { gap: space[8] },
});
