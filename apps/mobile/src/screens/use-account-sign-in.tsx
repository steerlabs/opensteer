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
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";
import type { HarnessSetupMethod, HostApiCommandInput } from "@opensteer/protocol";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo } from "react-native";
import { AccountSignInAside, AccountSignInSheet } from "./account-sign-in-sheet.js";
import { failureWords } from "../ui/client-feedback.js";

export type AccountSignInOutcome =
  | { readonly kind: "done"; readonly message: string }
  | { readonly kind: "failed"; readonly message: string };

interface OpenSheet {
  readonly added: boolean;
  readonly choosing: React.ComponentProps<typeof AccountSignInSheet>["choosing"];
  readonly flow: AccountSignInFlow | null;
  readonly key: number;
  readonly otherSources: (() => void) | null;
  readonly title: string;
  readonly whereLabel: string;
}

/**
 * The one way a screen opens the sign-in sheet. Render `sheet` beside the
 * screen's content; what happens once it has closed comes back through `report`.
 */
export function useAccountSignIn(
  client: HostClient,
  report: (outcome: AccountSignInOutcome) => void,
  options: {
    /** Shows a tab of the Home's browser, pushed over this screen. */
    readonly showTab?: (tabId: TabId) => void;
  } = {},
) {
  const [open, setOpen] = useState<OpenSheet | null>(null);
  /** The person is finishing this sign-in in a tab of the Home's browser. */
  const [aside, setAside] = useState(false);
  const flowRef = useRef<AccountSignInFlow | null>(null);
  const nextKey = useRef(0);
  useEffect(
    () => () => {
      void flowRef.current?.cancel();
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
        choosing: { onContinue: (choice) => start(choice, null), sources: engine.sources },
        flow: null,
        key,
        otherSources: null,
        title,
        whereLabel: environment.name,
      });
    const start = (choice: AddAccountChoice, otherSources: (() => void) | null) =>
      begin(
        key,
        {
          kind: "create",
          request: accountCreateRequest({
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
      },
      input.title,
      input.whereLabel,
      null,
      input.selectMethod,
    );
  };
  const close = (): void => {
    const flow = flowRef.current;
    flowRef.current = null;
    setAside(false);
    setOpen(null);
    // The sheet is gone by now, so a cleanup that failed can only be said on the screen under it.
    void flow?.cancel().then(() => {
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
  };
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
        onClose={close}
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
  return { addAccount, createAccount, sheet, signIn };
}

/** What the sheet is called when an existing account is signed in from where it is used. */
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
