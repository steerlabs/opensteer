import { deviceWords } from "@opensteer/client/computers";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { space } from "../theme.js";
import { AddressSentence } from "../ui/address-text.js";
import { AppText, SecondaryButton, SectionLabel } from "../ui/primitives.js";
import { plainSentence, type SentencePart } from "../ui/sentence-parts.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";

/**
 * What Add a device says on the phone: a Mac or a phone, as on the computer. A phone's screen
 * control is set up by cable on a computer with Opensteer, for an iPhone or an Android phone, so
 * it points there.
 * It is drawn inside the sheet's own scroll view, as the sheet's other content is, so its first
 * title sits under the sheet's header and its last row scrolls into reach at every text size.
 */
export function addDeviceGuideSections(input: {
  /** The company lets nobody add one: said in place of how to. */
  readonly refused?: string | null;
  readonly mac: {
    /** The company lets nobody add a computer, nor a phone's screen for agents. */
    readonly refused?: string | null;
    /** The Opensteer account's site, when this Opensteer has one: it links to the Mac app. */
    readonly portalOrigin: string | null;
    /** Opensteer's own HTTPS address when it is reached there, with no account site. */
    readonly publicOrigin?: string | null;
    readonly onShareLink: (link: string) => void;
  };
}): readonly NativeSettingsSection[] {
  if (input.refused)
    return [
      { key: "refused", title: "", rows: [{ key: "refused", kind: "text", label: input.refused }] },
    ];
  const { refused: macRefused } = input.mac;
  return [
    {
      key: "mac",
      title: deviceWords("add.mac"),
      rows: macRefused ? [{ key: "refused", kind: "text", label: macRefused }] : macRows(input.mac),
    },
    {
      key: "add-phone",
      title: deviceWords("add.phone"),
      rows: [{ key: "instructions", kind: "text", label: deviceWords("add.phone.steps") }],
    },
    ...(macRefused
      ? []
      : [
          {
            key: "phone-screen",
            title: "Screen control",
            rows: [
              {
                key: "iphone-screen",
                kind: "text",
                label: deviceWords("add.phone.iphoneScreen"),
                detail: deviceWords("add.phone.iphoneScreenDetail"),
              },
              {
                key: "android-screen",
                kind: "text",
                label: deviceWords("add.phone.agentPhone"),
                detail: deviceWords("add.phone.agentPhoneDetail"),
              },
              { key: "on-computer", kind: "text", label: deviceWords("add.phone.onMac") },
            ],
          } satisfies NativeSettingsSection,
        ]),
  ];
}

/**
 * Adding a Mac, in the order a person does it. With an Opensteer account, the app comes from the
 * account's download page (`/mac`), sent to the Mac from here, and signing in there offers Add
 * this Mac. Without an account site, Opensteer is opened directly at its own address.
 */
function macRows(mac: {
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
    label: `1. ${deviceWords("add.mac.install")}`,
  };
  const link = new URL("/mac", mac.portalOrigin).toString();
  return [
    install,
    {
      key: "link",
      kind: "button",
      label: deviceWords("add.mac.send"),
      onPress: () => mac.onShareLink(link),
    },
    { key: "sign-in", kind: "text", label: `2. ${deviceWords("add.mac.signIn")}` },
    { key: "add", kind: "text", label: `3. ${deviceWords("add.mac.add")}` },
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
