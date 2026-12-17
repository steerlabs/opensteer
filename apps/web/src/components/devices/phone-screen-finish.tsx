import { computerUseView, accessCopy } from "@opensteer/client/access";
import type { HostClient } from "@opensteer/client/host";
import {
  phoneScreenAccess,
  phoneScreenChoices,
  phoneUseView,
  setPhoneScreenAccess,
  type PhoneScreenChoice,
} from "@opensteer/client/integrations";
import { useHostSelector } from "@opensteer/client/react";
import { TabTargetSchema } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { useId, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { AccessEditor } from "../access/editor.js";
import { ScreenRule } from "../access/device.js";
import { useComputerAppData } from "../computer-apps/computer-apps-section.js";
import type { SetupStageProps } from "../computers/setup-stage.js";
import { Icon } from "../icon.js";
import { OptionRow } from "../option-row.js";
import { useToast } from "../toast.js";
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
  const access = phoneScreenAccess(input.machine);
  const name = `${input.machine.name}’s`;
  return {
    body: (
      <div className="phone-setup__more phone-screen-finish">
        <PhoneScreenAccessChoice client={input.client} machine={input.machine} />
        {input.tip}
      </div>
    ),
    detail: input.detail,
    icon: access ? "check-circle" : "phone",
    title:
      access === "read-write"
        ? `Agents can use ${name} screen`
        : access === "read"
          ? `Agents can see ${name} screen`
          : `${name} screen control is set up`,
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
  const toast = useToast();
  // The dialog is gone by the time a tab fails to open, so a toast says so.
  const openScreen = useOpenPhoneScreen(client, machine, (message) => {
    if (message) toast.error(message);
  });
  const usable = phoneScreenAccess(machine) !== null;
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
          disabled={!usable}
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

// Setup offers the most first, and at its end "Off" is said as what it is there: not yet.
const choices = [...phoneScreenChoices]
  .reverse()
  .map((choice) => (choice.value === "none" ? { ...choice, label: "Not yet" } : choice));

/** The first answer to what agents may do with the screen; the Home's answer shows as chosen. */
function PhoneScreenAccessChoice({
  client,
  machine,
}: {
  readonly client: HostClient;
  readonly machine: MachineSummary;
}) {
  if (client.accessRulesAvailable?.())
    return (
      <AccessEditor client={client}>
        {(editor) => {
          const device = editor.view.devices.find((d) => d.deviceId === machine.id);
          return device ? (
            <ScreenRule page={computerUseView(device)} editor={editor} />
          ) : (
            <p className="settings-footnote">{accessCopy.missing}</p>
          );
        }}
      </AccessEditor>
    );
  return <AccessRadios client={client} machine={machine} />;
}

function AccessRadios({
  client,
  machine,
}: {
  readonly client: HostClient;
  readonly machine: MachineSummary;
}) {
  const revision = useHostSelector(client, (snapshot) => snapshot.machineRevision);
  const apps = useComputerAppData(client, revision);
  const [pending, setPending] = useState<PhoneScreenChoice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const name = useId();
  const view = apps.data ? phoneUseView({ ...apps.data, hostConnected: true, machine }) : null;
  const current: PhoneScreenChoice = phoneScreenAccess(machine) ?? "none";
  const shown = pending ?? current;

  async function choose(choice: PhoneScreenChoice) {
    if (choice === current || pending) return;
    setPending(choice);
    setError(null);
    try {
      await act(client, { label: "change this", done: "changed" }, () =>
        setPhoneScreenAccess(client, machine, view?.connectionId ?? null, choice),
      );
      await apps.reload();
    } catch (reason) {
      setError(failureWords(reason));
    } finally {
      setPending(null);
    }
  }

  return (
    <fieldset className="phone-screen-finish__access" disabled={!view}>
      <legend>Screen access</legend>
      {choices.map((choice) => (
        <OptionRow
          as="radio"
          checked={shown === choice.value}
          detail={choice.detail}
          disabled={!view || pending !== null}
          framed
          key={choice.value}
          name={name}
          onSelect={() => void choose(choice.value)}
          title={choice.label}
          value={choice.value}
        />
      ))}
      {error ? (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}
