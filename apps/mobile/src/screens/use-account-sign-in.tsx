import {
  accountCreateRequest,
  directSource,
  startAccountSignIn,
  type AccountSignInFlow,
  type AccountSignInTarget,
  type AddAccountChoice,
  type EngineGroup,
  type EnvironmentSummary,
  type HostClient,
  type RequestedSignIn,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import type { HarnessAccentColor, TabId } from "@opensteer/core";
import type { HarnessSetupMethod, HostApiCommandInput } from "@opensteer/protocol";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo } from "react-native";
import {
  AccountSignInAside,
  AccountSignInSheet,
  AccountSignInStep,
  type AccountSignInProps,
} from "./account-sign-in-sheet.js";
import { failureWords } from "../ui/client-feedback.js";

export type AccountSignInOutcome =
  | { readonly kind: "done"; readonly message: string }
  | { readonly kind: "failed"; readonly message: string };

interface OpenSheet {
  readonly added: boolean;
  readonly choosing: AccountSignInProps["choosing"];
  readonly flow: AccountSignInFlow | null;
  readonly key: number;
  readonly onDone?: (() => void) | undefined;
  readonly otherSources: (() => void) | null;
  readonly title: string;
  readonly whereLabel: string;
}

/**
 * The one way a page opens the sign-in sheet. Render `sheet` beside the page's
 * content; what happens once it has closed comes back through `report`.
 */
export function useAccountSignIn(
  client: HostClient,
  report: (outcome: AccountSignInOutcome) => void,
  options: {
    /** Shows a tab of the Home's browser, pushed over this screen. */
    readonly showTab?: (tabId: TabId) => void;
  } = {},
) {
  const session = useSignInSession(client, report);
  const { aside, close, done, open, setAside } = session;
  const showTab = options.showTab;
  const sheet: ReactNode =
    open === null ? null : aside && open.flow ? (
      <AccountSignInAside
        flow={open.flow}
        key={open.key}
        onCancel={close}
        onDone={({ accountLabel }) => done(open.added, accountLabel)}
        onReturn={() => setAside(false)}
        title={open.title}
      />
    ) : (
      <AccountSignInSheet
        choosing={open.choosing}
        flow={open.flow}
        key={open.key}
        onClose={() => close("leave")}
        {...(!open.added ? { onCancel: close } : {})}
        onOtherSources={open.otherSources}
        onDone={({ accountLabel }) => done(open.added, accountLabel)}
        onShowTab={
          showTab
            ? (tabId) => {
                setAside(true);
                showTab(tabId);
              }
            : null
        }
        title={open.title}
        whereLabel={open.whereLabel}
      />
    );
  return {
    addAccount: session.addAccount,
    createAccount: session.createAccount,
    sheet,
    signIn: session.signIn,
  };
}

/**
 * The one way a route sheet signs in: as a step of that sheet, since nothing is
 * presented over a sheet. While `step` is not null, render it in place of the
 * sheet's content; Back leaves it and the sheet's content returns. What happens
 * once it has ended comes back through `report`.
 */
export function useAccountSignInStep(
  client: HostClient,
  report: (outcome: AccountSignInOutcome) => void,
  options: {
    /** Closes the route sheet the step is in. */
    readonly onCloseSheet: () => void;
    /** Closes the route sheet before opening the Home browser. */
    readonly onOpenPage?: (tabId: TabId) => void;
  },
) {
  const { close, done, open, signIn } = useSignInSession(client, report);
  const step: ReactNode =
    open === null ? null : (
      <AccountSignInStep
        choosing={open.choosing}
        flow={open.flow}
        key={open.key}
        onClose={() => close("leave")}
        onCancel={close}
        onShowTab={options.onOpenPage ?? null}
        onCloseSheet={options.onCloseSheet}
        onOtherSources={open.otherSources}
        onDone={({ accountLabel }) => done(open.added, accountLabel)}
        title={open.title}
        whereLabel={open.whereLabel}
      />
    );
  return { signIn, step };
}

export type OpenAccountSignIn = ReturnType<typeof useAccountSignIn>["signIn"];

/** The sign-in under way, wherever it is drawn: its flow, what it is called, and how it ends. */
function useSignInSession(client: HostClient, report: (outcome: AccountSignInOutcome) => void) {
  const [open, setOpen] = useState<OpenSheet | null>(null);
  /** The person is finishing this sign-in in a tab of the Home's browser. */
  const [aside, setAside] = useState(false);
  const flowRef = useRef<AccountSignInFlow | null>(null);
  const nextKey = useRef(0);
  useEffect(
    () => () => {
      void flowRef.current?.cancel("leave");
    },
    [],
  );

  const begin = (
    key: number,
    target: AccountSignInTarget,
    title: string,
    whereLabel: string,
    otherSources: (() => void) | null = null,
    selectMethod?: (methods: readonly HarnessSetupMethod[]) => string | undefined,
    onDone?: () => void,
  ): void => {
    const flow = startAccountSignIn({
      client,
      errorMessage: (cause) =>
        failureWords(cause, { label: "sign in" }, "That did not finish. Try again.") ?? "",
      ...(selectMethod ? { selectMethod } : {}),
      target,
    });
    flowRef.current = flow;
    setAside(false);
    setOpen({
      added: target.kind === "create",
      choosing: null,
      flow,
      key,
      onDone,
      otherSources,
      title,
      whereLabel,
    });
  };
  const addAccount = (engine: EngineGroup, environment: EnvironmentSummary): void => {
    const key = (nextKey.current += 1);
    const title = `Add ${engine.engineName} account`;
    const askForSource = () =>
      setOpen({
        added: true,
        choosing: {
          onContinue: (choice, accentColor) => start(choice, null, accentColor),
          sources: engine.sources,
        },
        flow: null,
        key,
        otherSources: null,
        title,
        whereLabel: environment.name,
      });
    const start = (
      choice: AddAccountChoice,
      otherSources: (() => void) | null,
      accentColor: HarnessAccentColor | null = null,
    ) =>
      begin(
        key,
        {
          kind: "create",
          request: accountCreateRequest({
            accentColor,
            choice,
            driverKind: engine.driverKind,
            engineName: engine.engineName,
            environmentId: environment.id,
            harnesses: client.getSnapshot().harnesses,
          }),
        },
        title,
        environment.name,
        otherSources,
      );
    const direct = directSource(engine.sources);
    if (!direct) {
      askForSource();
      return;
    }
    start(
      { fields: {}, source: direct },
      engine.sources.length > 1
        ? () => {
            const flow = flowRef.current;
            flowRef.current = null;
            void flow?.cancel();
            askForSource();
          }
        : null,
    );
  };
  const createAccount = (input: {
    readonly request: Extract<HostApiCommandInput, { readonly type: "harness.create" }>;
    readonly selectMethod?: (methods: readonly HarnessSetupMethod[]) => string | undefined;
    readonly title: string;
    readonly whereLabel: string;
  }): void => {
    begin(
      (nextKey.current += 1),
      { kind: "create", request: input.request },
      input.title,
      input.whereLabel,
      null,
      input.selectMethod,
    );
  };
  const signIn = (input: {
    readonly environmentId: string;
    readonly harnessInstanceId: string;
    /** One of the account's MCP servers, signed in to instead of the account. */
    readonly mcpServer?: string;
    readonly onDone?: () => void;
    readonly request?: RequestedSignIn;
    readonly selectMethod?: (methods: readonly HarnessSetupMethod[]) => string | undefined;
    readonly title: string;
    readonly whereLabel: string;
  }): void => {
    begin(
      (nextKey.current += 1),
      {
        environmentId: input.environmentId,
        harnessInstanceId: input.harnessInstanceId,
        kind: "existing",
        ...(input.mcpServer ? { mcpServer: input.mcpServer } : {}),
        ...(input.request ? { request: input.request } : {}),
      },
      input.title,
      input.whereLabel,
      null,
      input.selectMethod,
      input.onDone,
    );
  };
  const close = (intent?: "leave"): void => {
    const flow = flowRef.current;
    flowRef.current = null;
    setAside(false);
    setOpen(null);
    // The sign-in is gone by now, so a cleanup that failed can only be said where it was started.
    void flow?.cancel(intent).then(() => {
      const state = flow.getState();
      if (state.kind === "failed") report({ kind: "failed", message: state.message });
    });
  };

  const done = (added: boolean, accountLabel: string | null): void => {
    flowRef.current = null;
    setAside(false);
    setOpen(null);
    const message = added
      ? accountLabel
        ? `Added ${accountLabel}`
        : "Account added"
      : accountLabel
        ? `Signed in as ${accountLabel}`
        : "Signed in";
    void AccessibilityInfo.announceForAccessibility(message);
    report({ kind: "done", message });
    open?.onDone?.();
  };
  return { addAccount, aside, close, createAccount, done, open, setAside, signIn };
}

/** What the sign-in is called when an existing account is signed in from where it is used. */
export function placementSignIn(placement: ThreadPlacementOption) {
  return {
    environmentId: placement.environmentId,
    harnessInstanceId: placement.harnessInstanceId,
    title:
      placement.source?.kind === "compatible-endpoint"
        ? `Connect ${placement.accountName}`
        : `Sign in to ${placement.engineName}`,
    whereLabel: placement.whereLabel,
  };
}
