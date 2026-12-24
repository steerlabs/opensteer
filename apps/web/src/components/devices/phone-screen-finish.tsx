import { deviceFeatureView } from "@opensteer/client/access";
import type { HostClient } from "@opensteer/client/host";
import { TabTargetSchema } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { AccessEditor } from "../access/editor.js";
import { FeatureRule } from "../access/device.js";
import type { SetupStageProps } from "../computers/setup-stage.js";
import { Icon } from "../icon.js";
import { usePopUps } from "../pop-up.js";
import { act, failureWords } from "../use-action.js";
import { useOptionalWorkspace } from "../workspace/workspace-context.js";
import { deviceRoute } from "./device-routes.js";

/**
 * Where setting up a phone's screen ends, the same for an iPhone and an Android phone: what
 * agents may do with it now, as its Home says, with the choice to change that at once.
 */
export function phoneScreenFinishStage(input: {
  readonly client: HostClient;
  readonly machine: MachineSummary;
  /** How it is connected, in a sentence. */
  readonly detail: string;
  readonly tip?: ReactNode;
}): SetupStageProps {
  return {
    body: (
      <div className="phone-setup__more phone-screen-finish">
        <PhoneScreenAccessChoice client={input.client} machine={input.machine} />
        {input.tip}
      </div>
    ),
    detail: input.detail,
    icon: "check-circle",
    title: `${input.machine.name}’s screen is set up`,
    tone: "done",
  };
}

export function PhoneScreenFinishFooter({
  client,
  machine,
  onClose,
}: {
  readonly client: HostClient;
  readonly machine: MachineSummary;
  readonly onClose: () => void;
}) {
  const popUps = usePopUps();
  // The dialog is gone by the time a tab fails to open, so a pop-up says so.
  const openScreen = useOpenPhoneScreen(client, machine, (message) => {
    if (message) popUps.failed(message);
  });
  return (
    <>
      <Link
        className="btn btn--ghost phone-screen-finish__page"
        onClick={onClose}
        to={deviceRoute(machine.id)}
      >
        Open phone’s page
      </Link>
      <button className={openScreen ? "btn" : "btn btn--primary"} onClick={onClose} type="button">
        Done
      </button>
      {openScreen ? (
        <button
          className="btn btn--primary"
          onClick={() => {
            openScreen();
            onClose();
          }}
          type="button"
        >
          <Icon name="phone" />
          Open screen
        </button>
      ) : null}
    </>
  );
}

/** Opens the phone's screen in a tab, where this window has tabs. */
export function useOpenPhoneScreen(
  client: HostClient,
  machine: Pick<MachineSummary, "id">,
  onError: (message: string | null) => void,
): (() => void) | null {
  const workspace = useOptionalWorkspace();
  const tab = TabTargetSchema.safeParse({ kind: "phone", computerId: machine.id });
  if (!workspace || !tab.success) return null;
  return () => {
    const show = workspace.nav.beginPlaceOperation();
    void act(
      client,
      { label: "open this screen", done: "opened", happened: "this screen opened" },
      () => client.openTab(tab.data),
    )
      .then((opened) => show({ kind: "tab", tabId: opened.tabId }))
      .catch((reason: unknown) => onError(failureWords(reason)));
  };
}

/** The first answer to what agents may do with the screen, as the phone's page asks it. */
function PhoneScreenAccessChoice({
  client,
  machine,
}: {
  readonly client: HostClient;
  readonly machine: MachineSummary;
}) {
  return (
    <AccessEditor client={client}>
      {(editor) => {
        const device = editor.view.devices.find((d) => d.deviceId === machine.id);
        const screen = device?.features.find(({ kind }) => kind === "screen");
        return device && screen ? (
          <div className="card">
            <FeatureRule editor={editor} feature={deviceFeatureView(device, screen)} />
          </div>
        ) : null;
      }}
    </AccessEditor>
  );
}
