import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  PluginAccountReviewView,
  PluginAccountView,
  PluginRequirementTarget,
} from "@opensteer/protocol";
import { createClientAction } from "../actions/client-action.js";
import { presentClientIssue } from "../feedback/client-issue.js";
import type { HostClient } from "../host/client.js";
import {
  createPluginAccountAttempt,
  linkPluginAccount,
  pluginAccountComplete,
  pluginAccountDetail,
  pluginAccountValues,
  pluginConnectAccounts,
  pluginConsentLines,
  pluginOwnAppSteps,
  readPluginAccounts,
  savePluginOwnApp,
  updatePluginAccount,
  type PluginConnectPress,
  type PluginConnectView,
  type PluginSignInChoices,
  type PluginSignInPick,
  type PluginSignInSurface,
} from "../plugins/index.js";
import { usePluginSignIn } from "./use-plugin-sign-in.js";

/** The choice in the list of saved accounts that adds one instead. */
const anotherAccount = "another";
const reviewChanged = "This plugin changed what it asks for. Check it again, then connect.";

/**
 * Connecting an account to one plugin requirement, from what connecting agrees to until it is
 * done; or, for `own-app`, only adding an app of the person's own to sign in with later. The
 * Host checks the consent again when it links.
 */
export function usePluginConnect(input: {
  readonly client: HostClient;
  readonly surface: PluginSignInSurface;
  readonly target: PluginRequirementTarget;
  /** Null until it is read. */
  readonly review: PluginAccountReviewView | null;
  readonly purpose: "connect" | "own-app";
  /** What the plugin asks for changed: read the review again. */
  readonly onReviewChanged: () => void;
  readonly onConnected: () => void;
  /** Opens where the person signs in to their Opensteer account. */
  readonly onOpenAccount: () => void;
  readonly onDone: () => void;
}): PluginConnectView {
  const { client, onConnected, onReviewChanged, purpose, review, target } = input;
  const provider = review?.requirement.providerName ?? "";
  const { flow, state } = usePluginSignIn({
    client,
    surface: input.surface,
    target,
    enabled: review?.signIn ?? false,
  });
  const [opened, setScreen] = useState<"connect" | "create-app" | "app-codes" | null>(
    purpose === "own-app" ? null : "connect",
  );
  const [account, setAccount] = useState<string>();
  const [chosenWay, setWay] = useState<"sign-in" | "key">();
  const [methodName, setMethod] = useState<string>();
  const [keyMethodName, setKeyMethod] = useState<string>();
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const [codes, setCodes] = useState({ id: "", secret: "" });
  const [pageOpened, setPageOpened] = useState(false);
  const [name, setName] = useState<string>();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** The account connected without a sign-in, or null once an app was saved. */
  const [finished, setFinished] = useState<{ account: string | null; added: boolean }>();

  // The choices stay on screen while the next sign-in is made ready.
  const kept = useRef<PluginSignInChoices | null>(null);
  if ("choices" in state) kept.current = state.choices;
  const choices = kept.current;
  const method = choices?.methods.find((entry) => entry.method === methodName);
  const signIn = method ?? choices?.methods[0];
  const setback = "setback" in state ? state.setback : undefined;
  // An app the person has already needs only its codes; the step before is behind Back.
  const screen = opened ?? (choices?.methods[0]?.app === "own" ? "app-codes" : "create-app");

  const done = finished ?? (state.step === "completed" ? { ...state, added: true } : undefined);
  const connected = done?.account ?? null;
  const accounts = useConnectedAccounts(client, connected !== null);
  const latest = useRef({ onConnected, onReviewChanged });
  latest.current = { onConnected, onReviewChanged };
  const completed = done !== undefined;
  useEffect(() => {
    if (completed) latest.current.onConnected();
  }, [completed]);
  /** Agreeing is the first screen's, so a plugin that asks for something else goes back to it. */
  const reviewAgain = useCallback(() => {
    latest.current.onReviewChanged();
    if (purpose === "own-app") return;
    setProblem(reviewChanged);
    setScreen("connect");
  }, [purpose]);
  useEffect(() => {
    if (setback?.kind === "review-changed") reviewAgain();
    if (setback?.kind === "app-rejected") setScreen("app-codes");
  }, [reviewAgain, setback]);
  // What the person reads and what a sign-in agrees to are read apart: a plugin that changed
  // between the two is read again, and nothing can be agreed to until both say the same.
  const shown = review?.consent.digest;
  const agreed = choices?.consent.digest;
  const same = !shown || !agreed || shown === agreed;
  useEffect(() => {
    if (same) return;
    reviewAgain();
    void flow.prepare();
  }, [agreed, flow, reviewAgain, same, shown]);

  const createAccount = useMemo(() => createPluginAccountAttempt(client), [client]);
  const run = <T>(
    words: { readonly label: string; readonly done: string; readonly happened: string },
    execute: () => Promise<T>,
    then: (value: T) => void,
  ) => {
    if (pending) return;
    setPending(true);
    setProblem(null);
    const action = createClientAction<void, T>(client, { key: words.label, ...words, execute });
    void action.run(undefined).then((outcome) => {
      action.dispose();
      setPending(false);
      if (outcome.kind === "confirmed") return then(outcome.value);
      if (outcome.issue?.reason === "plugin-consent-changed") reviewAgain();
      else setProblem(outcome.issue ? presentClientIssue(outcome.issue).title : null);
    });
  };
  const connect = <T extends { readonly id: string } | void>(
    execute: () => Promise<T>,
    id: (value: T) => string,
    added: boolean,
  ) =>
    run(
      { label: "connect the account", done: "connected", happened: "the account was connected" },
      execute,
      (value) => setFinished({ account: id(value), added }),
    );
  const show = (next: typeof screen) => {
    setProblem(null);
    setScreen(next);
  };
  const begin = (pick: PluginSignInPick) => {
    setProblem(null);
    flow.start(pick);
  };

  const blank: PluginConnectView = {
    screen: "connect",
    title: review ? `Connect ${provider}` : "Connect an account",
    step: null,
    text: null,
    facts: [],
    accounts: null,
    ways: null,
    copy: null,
    permissions: [],
    fields: [],
    error: problem,
    primary: null,
    loading: false,
    note: null,
    back: null,
    links: [],
  };
  if (!review) return { ...blank, loading: true };
  // Which step is first is known once the choices are.
  if (opened === null && !choices && state.step !== "unavailable")
    return { ...blank, title: `Your ${provider} app`, loading: true };
  const ways =
    choices && choices.methods.length > 1 && signIn
      ? {
          label: `Which ${provider} account?`,
          choices: choices.methods.map((entry) => ({
            value: entry.method,
            label: entry.label ?? entry.method,
            detail: null,
          })),
          value: signIn.method,
          pick: setMethod,
        }
      : null;
  const service = signIn?.service.name ?? provider;

  if (done) {
    if (connected === null)
      return {
        ...blank,
        screen: "done",
        title: `${service} is ready`,
        text: `Next time you connect ${service}, it uses your app.`,
        primary: { label: "Done", press: input.onDone },
      };
    const row = accounts?.find(({ id }) => id === connected);
    const several =
      done.added &&
      row !== undefined &&
      accounts!.some((other) => other.provider === row.provider && other.id !== row.id);
    const next = name?.trim();
    return {
      ...blank,
      screen: "done",
      title: "Connected",
      text: [
        row?.identity ? `Signed in as ${row.identity}.` : null,
        `Your agents can use ${provider} now.`,
      ]
        .filter(Boolean)
        .join(" "),
      fields: several
        ? [
            {
              key: "name",
              label: "Name it so you can tell your accounts apart",
              description: null,
              optional: false,
              secret: false,
              numeric: false,
              choices: null,
              value: name ?? row.label,
              change: setName,
            },
          ]
        : [],
      primary: {
        label: "Done",
        busy: pending,
        disabled: several && next === "",
        press: () =>
          several && next && next !== row.label
            ? run(
                { label: "name the account", done: "named", happened: "the account was named" },
                () => updatePluginAccount(client, { accountId: connected, label: next }),
                input.onDone,
              )
            : input.onDone(),
      },
    };
  }

  if (state.step === "waiting")
    return {
      ...blank,
      screen: "waiting",
      title: "Finish in your browser",
      text: "We'll know when you're done.",
      error:
        state.issue ?? (state.statusFailed ? "Couldn't check how the sign-in is going." : null),
      primary: state.statusFailed
        ? { label: "Check again", press: () => flow.retryStatus() }
        : { label: "Waiting…", busy: true, press: () => undefined },
      links: [
        {
          label: state.cancelling ? "Cancelling…" : "Cancel",
          disabled: state.cancelling,
          press: () => void flow.cancel(),
        },
      ],
    };

  const starting = state.step === "starting";
  const issue = state.step === "choosing" ? state.issue : undefined;
  const error =
    problem ??
    issue ??
    (setback?.kind === "app-rejected"
      ? `${service} didn't accept these codes. Check them and paste them again.`
      : setback?.message) ??
    null;
  const own = signIn?.ownApp ?? null;
  /** A press on a sign-in needs one ready to use up, for what the person has read. */
  const ready = state.step === "choosing" && same;

  const impossible = `${provider} accounts can't be connected from here yet.`;
  if (screen !== "connect") {
    if (choices && !own) return { ...blank, text: impossible };
    const loading = own === null;
    if (screen === "create-app" || !own) {
      const page = signIn?.service.appsUrl ?? null;
      const next: PluginConnectPress = {
        label: page && !pageOpened ? "I've created it" : "Next",
        press: () => show("app-codes"),
      };
      const open = page && {
        label: pageOpened ? `Open ${service} again` : `Open ${service}`,
        url: page,
        opens: true,
        press: () => setPageOpened(true),
      };
      return {
        ...blank,
        screen: "create-app",
        title: `Create an app at ${service}`,
        step: 1,
        text: page
          ? `When ${service} asks for a Redirect URI, paste this:`
          : `You do this in ${service}'s developer settings. When it asks for a Redirect URI, paste this:`,
        // Asked already on the first screen, where the person came through one.
        ways: purpose === "own-app" ? ways : null,
        copy: own && { label: "Redirect URI", value: own.redirectUri },
        permissions: own?.scopes ?? [],
        error: own ? problem : error,
        loading: loading && state.step !== "unavailable",
        primary: loading
          ? state.step === "unavailable"
            ? { label: "Try again", press: () => void flow.prepare() }
            : null
          : open && !pageOpened
            ? open
            : next,
        back: purpose === "connect" ? () => show("connect") : null,
        links: [
          ...(loading || !open ? [] : [pageOpened ? open : next]),
          ...(purpose === "connect" && signIn?.either
            ? [
                {
                  label: "Use Opensteer's app",
                  opens: true,
                  disabled: !ready,
                  press: () => {
                    setScreen("connect");
                    begin({ method: { ...signIn, app: "ready", client: { automatic: true } } });
                  },
                },
              ]
            : []),
        ],
      };
    }
    const one = own.secret === "none";
    const ownApp = {
      clientId: codes.id,
      ...(one ? {} : { clientSecret: codes.secret }),
    };
    const complete =
      codes.id.trim() !== "" && (own.secret !== "required" || codes.secret.trim() !== "");
    const { issuer } = own;
    return {
      ...blank,
      screen: "app-codes",
      title: one ? `Paste the code from ${service}` : `Paste two codes from ${service}`,
      step: 2,
      text: one ? "It's on your app's page." : "They're on your app's page.",
      fields: [
        {
          key: "client-id",
          label: "Client ID",
          description: null,
          optional: false,
          secret: false,
          numeric: false,
          choices: null,
          value: codes.id,
          change: (id) => setCodes((now) => ({ ...now, id })),
        },
        ...(one
          ? []
          : [
              {
                key: "client-secret",
                label: "Client secret",
                description: null,
                optional: own.secret === "optional",
                secret: true,
                numeric: false,
                choices: null,
                value: codes.secret,
                change: (secret: string) => setCodes((now) => ({ ...now, secret })),
              },
            ]),
      ],
      error,
      primary:
        purpose === "own-app"
          ? {
              label: "Save",
              busy: pending,
              disabled: !complete || issuer === null,
              press: () =>
                issuer !== null &&
                run(
                  { label: "save your app", done: "saved", happened: "your app was saved" },
                  () => savePluginOwnApp(client, { issuer, ...ownApp }),
                  () => setFinished({ account: null, added: false }),
                ),
            }
          : {
              label: "Sign in",
              opens: true,
              busy: starting,
              disabled: !complete || !ready,
              press: () => signIn && begin({ method: signIn, ownApp }),
            },
      back: () => show("create-app"),
    };
  }

  const keys = review.methods;
  const { first, offered } = pluginConnectAccounts(review);
  const chosen =
    account === anotherAccount
      ? undefined
      : (offered.find(({ id }) => id === account) ?? first ?? undefined);
  const usable = choices?.methods.some(({ app }) => app !== "needed") ?? false;
  // A key is easier than an app of one's own, so it goes first where that is what signing in takes.
  const way =
    chosenWay ??
    (!review.signIn || (choices !== null && !usable && keys.length > 0) ? "key" : "sign-in");
  const again = review.stale.length > 0;
  const view: PluginConnectView = {
    ...blank,
    // A saved account is only agreed to again; adding one is signing in, or pasting a key.
    ...(again && chosen ? { title: `Allow ${provider} again` } : {}),
    ...(again && !chosen && way === "sign-in" ? { title: `Sign in to ${provider} again` } : {}),
    error,
    facts: pluginConsentLines({
      consent: review.consent,
      author: review.plugin.author,
      credential: review.signIn && (chosen || way !== "key") ? "sign-in" : "key",
      endsAt: chosen || way === "key" ? undefined : signIn?.service.endsAt,
    }),
    accounts:
      offered.length > 0
        ? {
            label: "Account",
            choices: [
              ...offered.map((entry) => ({
                value: entry.id,
                label: entry.label,
                detail: pluginAccountDetail(entry) || null,
              })),
              ...(review.signIn || keys.length
                ? [{ value: anotherAccount, label: "Another account", detail: null }]
                : []),
            ],
            value: chosen?.id ?? anotherAccount,
            pick: setAccount,
          }
        : null,
  };
  if (chosen)
    return {
      ...view,
      primary: {
        label: `Use ${chosen.label}`,
        busy: pending,
        press: () =>
          connect(
            () =>
              linkPluginAccount(client, target, chosen.id, review.consent).then(() => undefined),
            () => chosen.id,
            false,
          ),
      },
    };

  const useKey: PluginConnectPress = {
    label: "Use an API key",
    press: () => {
      setProblem(null);
      setWay("key");
    },
  };
  if (way === "key" && keys.length) {
    const key = keys.find((entry) => entry.method === keyMethodName) ?? keys[0]!;
    return {
      ...view,
      ways:
        keys.length > 1
          ? {
              label: "How to connect",
              choices: keys.map((entry) => ({
                value: entry.method,
                label: entry.label,
                detail: null,
              })),
              value: key.method,
              pick: (value) => {
                setKeyMethod(value);
                setValues({});
              },
            }
          : null,
      fields: key.fields.map((field) => ({
        key: field.name,
        label: field.title,
        description: field.description,
        optional: !field.required,
        secret: !field.plain && field.type === "string" && !field.choices,
        numeric: field.type === "number" || field.type === "integer",
        choices:
          field.choices?.map(String) ?? (field.type === "boolean" ? ["true", "false"] : null),
        value: values[field.name] ?? "",
        change: (value) => setValues((now) => ({ ...now, [field.name]: value })),
      })),
      primary: {
        label: "Connect",
        busy: pending,
        disabled: !pluginAccountComplete(key.fields, values),
        press: () =>
          connect(
            () =>
              createAccount({
                provider: review.requirement.provider,
                method: key.method,
                fields: pluginAccountValues(key.fields, values),
                link: { ...target, consent: review.consent },
              }),
            ({ id }) => id,
            true,
          ),
      },
      links: signIn
        ? [
            usable
              ? {
                  label: "Sign in instead",
                  press: () => {
                    setProblem(null);
                    setWay("sign-in");
                  },
                }
              : { label: `Sign in with my own ${service} app`, press: () => show("create-app") },
          ]
        : [],
    };
  }

  if (state.step === "unavailable")
    return {
      ...view,
      primary: { label: "Try again", press: () => void flow.prepare() },
      links: keys.length ? [useKey] : [],
    };
  if (!review.signIn || (choices && !signIn)) return { ...view, facts: [], text: impossible };
  if (!signIn) return { ...view, loading: true };

  const needsAccount = setback?.kind === "account-link-required" || choices?.accountNeeded;
  const useOwn: PluginConnectPress = {
    label: `Use my own ${service} app`,
    press: () => show("create-app"),
  };
  return {
    ...view,
    ways,
    ...(needsAccount && signIn.app !== "own"
      ? {
          primary: { label: "Sign in to Opensteer", press: input.onOpenAccount },
          note: "After that, most services take one button",
        }
      : signIn.app === "needed"
        ? {
            primary: { label: `Set up ${service}`, press: () => show("create-app") },
            note: `One-time setup, ${pluginOwnAppSteps} steps`,
          }
        : {
            primary: {
              label: setback ? "Try again" : "Sign in",
              opens: true,
              busy: starting,
              disabled: !ready,
              press: () => begin({ method: signIn }),
            },
            note: signIn.app === "own" ? `Using your own ${service} app` : null,
          }),
    links: [
      ...(keys.length ? [useKey] : []),
      ...(signIn.app === "own"
        ? [{ label: "Change", press: () => show("create-app") }]
        : own && (signIn.app === "ready" || needsAccount)
          ? [useOwn]
          : []),
    ],
  };
}

/** Every saved account once one is connected, read again as the Host learns whose it is. */
function useConnectedAccounts(client: HostClient, connected: boolean) {
  const [accounts, setAccounts] = useState<readonly PluginAccountView[] | null>(null);
  useEffect(() => {
    if (!connected) return;
    let closed = false;
    const read = () =>
      void readPluginAccounts(client).then(
        (read) => !closed && setAccounts(read.accounts),
        // The account is connected either way; only its name waits.
        () => undefined,
      );
    read();
    const stop = client.subscribePluginsChanged(read);
    return () => {
      closed = true;
      stop();
    };
  }, [client, connected]);
  return accounts;
}
