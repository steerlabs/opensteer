import { useState } from "react";
import {
  interfaceDraft,
  selectInterface,
  unwrapRpcResult,
  type HostClient,
} from "@opensteer/client/host";
import { usePhoneInterface, type PhoneInterface } from "../layout/phone-interface.js";
import { notDone, settingsFooter, useScreenAction } from "../ui/client-feedback.js";
import type { InterfaceSetting } from "./settings-form.types.js";

/** The words for what the Home has chosen for this phone. */
export function interfaceSettingModel(phone: PhoneInterface): {
  readonly title: string;
  readonly detail: string;
  /** A layout is active, drawn or not: the way back to the standard interface is offered. */
  readonly custom: boolean;
} {
  if (phone.kind === "standard")
    return { title: "Standard", detail: "Opensteer’s own interface.", custom: false };
  const { author, createdAt } = phone.build;
  const made = `Made${author.label ? ` by ${author.label}` : ""} on ${new Date(
    createdAt,
  ).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}.`;
  if (phone.kind === "layout")
    return {
      title: "Custom",
      detail: `One of your plugins draws the sidebar. ${made}`,
      custom: true,
    };
  const why = {
    home: "This Opensteer doesn’t read its layout’s version",
    app: "Its layout needs a newer version of this app",
    invalid: "This app can’t read its layout",
  }[phone.reason];
  return {
    title: "Standard",
    detail: `A custom layout is chosen, but this phone shows the standard interface. ${why}. ${made}`,
    custom: true,
  };
}

type Switch = { expected: string | null; buildId: string | null };

/** Both native settings forms use the same review and the Home's existing phone read. */
export function useInterfaceSetting(hostClient: HostClient | null): InterfaceSetting | null {
  const phone = usePhoneInterface(hostClient);
  const [review, setReview] = useState<(Switch & { client: HostClient }) | null>(null);
  const change = useScreenAction<Switch, void>(hostClient, "mobile-interface", {
    label: "change the phone sidebar",
    done: "switched",
    happened: "the sidebar was changed",
    execute: async ({ expected, buildId }) => {
      try {
        await selectInterface(
          hostClient!,
          "mobile",
          phone.platforms?.mobile.supportsReview ? expected : undefined,
          buildId,
        );
      } finally {
        phone.refresh();
      }
    },
    reconcile: async ({ buildId }) => {
      const held = unwrapRpcResult(await hostClient!.rpc["ui.get"]({})).platforms.mobile;
      phone.refresh();
      if ((held.active?.buildId ?? null) !== buildId) return notDone("switched");
      return { kind: "confirmed", value: undefined };
    },
  });
  if (!hostClient || !phone.data || !phone.platforms) return null;
  const { mobile, web } = phone.platforms;
  const model = interfaceSettingModel(phone.data);
  const expected = mobile.active?.buildId ?? null;
  const draft = interfaceDraft(mobile);
  const previous =
    mobile.supportsReview &&
    mobile.builds.find(
      (build) =>
        build.compatible &&
        !build.draft &&
        (!mobile.active || build.buildId === mobile.active.review?.replaces),
    );
  const pending = review?.client === hostClient && review.expected === expected ? review : null;
  const candidate = [draft, previous].find((build) => build?.buildId === pending?.buildId);
  const action = (label: string, onPress: () => void) => ({
    label,
    disabled: change.running,
    onPress,
  });
  const choose = (label: string, buildId: string | null) =>
    action(label, () => setReview({ client: hostClient, expected, buildId }));
  const line = settingsFooter(change.line) ?? null;
  if (pending && (candidate || pending.buildId === null)) {
    const sidebar = candidate?.review?.sidebar;
    const source = sidebar ? "Provided by " + sidebar.plugin + " using " + sidebar.tool + ". " : "";
    const screens = (candidate?.fileCount ?? 0) > 1 ? "Includes custom screens. " : "";
    return {
      title: candidate ? "Review phone sidebar" : "Use Standard?",
      detail:
        source +
        screens +
        (candidate ? "Custom interfaces · Beta. Only use plugins you trust. " : "") +
        "This changes the sidebar on all phones using this Home. Desktop and web stay the same.",
      actions: [
        action(
          !candidate
            ? "Use Standard on all phones"
            : !candidate.draft
              ? "Restore sidebar"
              : expected
                ? "Apply update"
                : "Enable & use sidebar",
          () => {
            setReview(null);
            void change.run({ expected, buildId: pending.buildId });
          },
        ),
        action("Cancel", () => setReview(null)),
      ],
      line,
    };
  }
  const other = interfaceDraft(web)
    ? " Review your desktop and web preview on a computer."
    : web.active?.compatible === false
      ? " Desktop and web are using Standard until you update them on a computer."
      : "";
  return {
    title: model.title,
    detail: model.detail + " This setting applies to all phones on this Home." + other,
    actions: [
      ...(draft ? [choose("Review phone sidebar", draft.buildId)] : []),
      ...(previous ? [choose("Restore previous sidebar", previous.buildId)] : []),
      ...(model.custom ? [choose("Use standard interface", null)] : []),
    ],
    line,
  };
}
