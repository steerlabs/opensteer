import { mutationIdempotencyKey, unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import {
  phoneInterfaceOf,
  usePhoneInterface,
  type PhoneInterface,
} from "../layout/phone-interface.js";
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
  if (phone.kind === "layout") {
    const titles = phone.layout.sidebar.map(({ title }) => title);
    return {
      title: "Custom",
      detail: `Adds ${titles.join(", ")} to the sidebar. ${made}`,
      custom: true,
    };
  }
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

/**
 * The Interface section: what this Home has chosen for the phone, live as it changes, and the
 * way back to the standard interface.
 */
export function useInterfaceSetting(hostClient: HostClient | null): InterfaceSetting | null {
  const phone = usePhoneInterface(hostClient);
  const standard = useScreenAction(hostClient, "mobile-interface-standard", {
    label: "use the standard interface",
    done: "switched",
    happened: "the standard interface was chosen",
    execute: async () => {
      // The command's own receipt is the confirmation; the sidebar follows the Home's settings.
      await hostClient!.dispatch({
        type: "ui.activate",
        idempotencyKey: mutationIdempotencyKey("ui-activate-mobile"),
        platform: "mobile",
        buildId: null,
      });
      phone.refresh();
    },
    reconcile: async () => {
      // Only the Home's own record says whether the command took.
      const held = phoneInterfaceOf(
        unwrapRpcResult(await hostClient!.rpc["ui.get"]({})).platforms.mobile,
      );
      phone.refresh();
      if (held.kind !== "standard") return notDone("switched");
      return { kind: "confirmed", value: undefined };
    },
  });
  if (hostClient === null || phone.data === null) return null;
  const model = interfaceSettingModel(phone.data);
  return {
    title: model.title,
    detail: model.detail,
    actions: model.custom
      ? [
          {
            label: "Use standard interface",
            disabled: standard.running,
            onPress: () => void standard.run(undefined),
          },
        ]
      : [],
    line: settingsFooter(standard.line) ?? null,
  };
}
