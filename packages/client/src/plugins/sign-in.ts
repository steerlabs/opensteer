import {
  createClientAction,
  type ClientActionSpec,
  type ActionOutcome,
} from "../actions/client-action.js";
import { presentClientIssue } from "../feedback/client-issue.js";
import { clientScopeKey } from "../connections/connection-controller.js";
import { createClientRead, type ClientRead } from "../reads/client-read.js";
import type { z } from "zod";
import type {
  PluginOAuthClientChoiceSchema,
  PluginOAuthMethodsSchema,
  PluginOAuthStartSchema,
  PluginOAuthStatusSchema,
  PluginRequirementTarget,
  PluginSignInService,
} from "@opensteer/protocol";
import {
  authorizationStatusReturned,
  authorizationTerminalStatuses,
  waitForAuthorizationAttempt,
} from "../host/authorization-attempt.js";
import { isHostRefusal, type HostClient } from "../host/client.js";
import { mutationIdempotencyKey, unwrapRpcResult } from "../host/host-session-client.js";

/**
 * Signing in to an account for one plugin requirement. The Host prepares a
 * connection with the consent and the ways in it offers; the person picks one;
 * begin carries that consent and the method's review back unchanged; the
 * surface opens the provider's page and brings it back; the Host's own status
 * says how it ended. Closing the screen is not cancelling: only `cancel` is.
 */
export type PluginOAuthMethods = z.infer<typeof PluginOAuthMethodsSchema>;
export type PluginOAuthStatus = z.infer<typeof PluginOAuthStatusSchema>;
export type PluginOAuthStart = z.infer<typeof PluginOAuthStartSchema>;
export type PluginOAuthClientChoice = z.infer<typeof PluginOAuthClientChoiceSchema>;
export type PluginSignInHost = Pick<HostClient, "rpc" | "dispatch">;
export type PluginSignInClient = PluginSignInHost & Pick<HostClient, "connection">;
export type PluginAttemptId = PluginOAuthStatus["attemptId"];

/* ---- What the person signs in with ---- */

/** Registering an app of the person's own at the service, and what it gives back. */
export interface PluginOwnAppForm {
  /** Where the app is kept: its service's own identity, never shown. */
  readonly issuer: string | null;
  /** The exact address to register at the service. */
  readonly redirectUri: string;
  /** What to allow the app there. */
  readonly scopes: readonly string[];
  /** Whether the service gives a client secret with the ID. */
  readonly secret: "required" | "optional" | "none";
}

/** One way in at the service. A press signs in with one app, never a choice between them. */
export interface PluginSignInMethod {
  readonly method: string;
  readonly review: string;
  /** Tells several ways apart, such as a region or a sandbox; null when there is only one. */
  readonly label: string | null;
  readonly service: PluginSignInService;
  /**
   * Whose app signs in. `ready`: one Opensteer has or registers by itself. `own`: the person's,
   * once they have added it. `needed`: nobody's yet, so they add theirs first.
   */
  readonly app: "ready" | "own" | "needed";
  /** Beside the person's own app, one is `ready` too. */
  readonly either: boolean;
  /** What begin names as the client; null lets the Host use the one that is ready. */
  readonly client: PluginOAuthClientChoice | null;
  /** Null where only Opensteer's app may sign in. */
  readonly ownApp: PluginOwnAppForm | null;
}

export interface PluginSignInChoices {
  readonly connection: string;
  /** Sent back unchanged with begin. */
  readonly consent: PluginOAuthMethods["consent"];
  readonly methods: readonly PluginSignInMethod[];
  /** Opensteer's own apps need the person signed in to their Opensteer account, and they aren't. */
  readonly accountNeeded: boolean;
}

const text = (value: unknown) => (typeof value === "string" && value ? value : null);
const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/** "oauthEu" is "EU", "liveOAuth" is "Live": a method's name without the part every one shares. */
function methodLabel(method: string) {
  const words = method
    .replace(/o_?auth2?/giu, " ")
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .replace(/[-_\s]+/gu, " ")
    .trim();
  if (!words) return "Standard";
  return /^[a-z]{2}\d*$/iu.test(words)
    ? words.toLocaleUpperCase()
    : `${words[0]!.toLocaleUpperCase()}${words.slice(1).toLocaleLowerCase()}`;
}

/** The browser sign-ins a preparation offers. API keys are offered by the review. */
export function pluginSignInChoices(
  prepared: PluginOAuthMethods,
  providerName: string,
): PluginSignInChoices {
  const offered = prepared.methods.flatMap((entry) => {
    const { setup } = entry;
    if (setup.kind !== "oauth2" || setup.grant !== "authorization_code") return [];
    // The newest: saving another for the service leaves an earlier one until it is removed.
    const own = (Array.isArray(setup.clients) ? setup.clients : [])
      .flatMap((client) =>
        client && typeof client === "object" && !Array.isArray(client) && client.source === "manual"
          ? (text(client.id) ?? [])
          : [],
      )
      .at(-1);
    const app = own ? "own" : setup.mode === "automatic" ? "ready" : "needed";
    if (app === "needed" && entry.ownApp === false) return [];
    return [
      {
        accountNeeded: app === "needed" && setup.oneClickUnavailable === "account-not-linked",
        method: {
          method: entry.method,
          review: entry.review,
          service: entry.service ?? { name: providerName, appsUrl: null },
          app,
          either: app === "own" && setup.mode === "automatic",
          client: own ? { id: own } : null,
          ownApp:
            entry.ownApp === false
              ? null
              : {
                  issuer: text(setup.issuer),
                  redirectUri: prepared.redirectUri,
                  scopes: strings(setup.scopes),
                  secret:
                    setup.tokenEndpointAuthMethod === "none"
                      ? "none"
                      : setup.tokenEndpointAuthMethod === undefined
                        ? "optional"
                        : "required",
                },
        } satisfies Omit<PluginSignInMethod, "label">,
      },
    ];
  });
  return {
    connection: prepared.connection,
    consent: prepared.consent,
    methods: offered.map(({ method }) => ({
      ...method,
      label: offered.length > 1 ? methodLabel(method.method) : null,
    })),
    accountNeeded: offered.length > 0 && offered.every(({ accountNeeded }) => accountNeeded),
  };
}

/* ---- How a surface opens the provider and brings it back ---- */

/** What begin tells the Host about the way back. */
export interface PluginSignInRoute {
  readonly returnPath: string;
  readonly finish?: "app";
  readonly appReturnPort?: number;
}
/** One sign-in's trip through the browser on this surface. */
export interface PluginSignInLaunch {
  route(): Promise<PluginSignInRoute>;
  /**
   * Opens the provider's page for the started attempt. Resolves once it is open,
   * or, where the browser returns to this call, once that return was delivered.
   * Rejects with `PluginSignInDismissed` when the person closed the browser's
   * own sign-in sheet, which ends the sign-in.
   */
  launch(started: PluginOAuthStart): Promise<void>;
  /** The attempt never started: close anything `open` opened. */
  abandon(): void;
}
export interface PluginSignInSurface {
  readonly surface: "web" | "desktop" | "native";
  /**
   * Called inside the person's click, before anything is awaited, so a browser
   * can open its window while it still may.
   */
  open(): PluginSignInLaunch;
}

/** The person closed the system sign-in sheet. */
export class PluginSignInDismissed extends Error {
  constructor() {
    super("Sign-in was closed.");
  }
}

/* ---- Returns ---- */

/**
 * Hands an app return's one-use proof to the Host and wakes anything waiting on
 * this attempt with the Host's answer.
 */
export async function returnPluginAuthorization(
  client: PluginSignInHost,
  attemptId: PluginAttemptId,
  returnProof: string,
): Promise<PluginOAuthStatus> {
  const result = await client.dispatch({
    type: "plugin.authorization.return",
    idempotencyKey: `plugin-auth-return:${attemptId}`,
    attemptId,
    returnProof,
  });
  if (result.type !== "plugin.authorization.return")
    throw new Error("The Host answered a different command.");
  const { type: _type, ...status } = result;
  authorizationStatusReturned(client, attemptId, status);
  return status;
}

/** Reads a plugin attempt until it ends. On web this read is what finishes an Account-proven result. */
export function waitForPluginAuthorization(input: {
  readonly client: Pick<HostClient, "rpc">;
  readonly attemptId: PluginAttemptId;
  readonly expiresAt?: string;
  readonly signal?: AbortSignal;
  readonly pollIntervalMilliseconds?: number;
  readonly sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}): Promise<PluginOAuthStatus> {
  const { client, ...rest } = input;
  return waitForAuthorizationAttempt<PluginOAuthStatus>({
    ...rest,
    client,
    read: async () =>
      unwrapRpcResult(await client.rpc["plugin.authorization.get"]({ attemptId: input.attemptId })),
    expired: (status) => ({ ...status, status: "expired", failureCode: null }),
  });
}

/* ---- What a person is told ---- */

export type PluginSignInEnd =
  | { readonly kind: "completed"; readonly account: string }
  | {
      readonly kind:
        | "denied"
        | "failed"
        /** The service refused the person's own app: its codes are wrong. */
        | "app-rejected"
        | "expired"
        | "cancelled"
        /** The Host is reached remotely and must be linked to an Account first. */
        | "account-link-required"
        /** What the person reviewed changed; prepare again. */
        | "review-changed"
        | "error";
      readonly message: string;
    };

/** One sentence for a failure code the Host recorded; codes it adds later read as the generic one. */
export function pluginSignInFailure(failureCode: string | null): string {
  switch (failureCode) {
    case "account-link-mismatch":
      return "Your Opensteer account changed during sign-in. Sign in again.";
    case "plugin-declaration-changed":
      return "The plugin changed what it asks for during sign-in. Review it and sign in again.";
    case "scope-escalation":
      return "The service didn't grant every permission the plugin needs. Sign in again and approve them all.";
    case "client-rejected":
      return "The service didn't accept the app Opensteer signed in with. Try again later.";
    case "grant-rejected":
      return "The service rejected the sign-in. Start again.";
    case "invalid-provider-response":
      return "The service answered the sign-in in a way Opensteer can't use. Try again.";
    case "provider-exchange-failed":
    case "exchange-failed":
      return "The service couldn't finish the sign-in. Try again.";
    default:
      return "The sign-in didn't finish. Try again.";
  }
}

/** `own`: the person's own app signed in, so a service that refuses it refuses their codes. */
export function pluginSignInEnd(status: PluginOAuthStatus, own = false): PluginSignInEnd {
  switch (status.status) {
    case "completed":
      return status.account
        ? { kind: "completed", account: status.account }
        : { kind: "failed", message: pluginSignInFailure(null) };
    case "denied":
      return { kind: "denied", message: "You didn't approve access." };
    case "expired":
      return { kind: "expired", message: "The sign-in took too long and expired. Start again." };
    case "cancelled":
      return { kind: "cancelled", message: "Sign-in was cancelled." };
    case "failed":
      return {
        kind: own && status.failureCode === "client-rejected" ? "app-rejected" : "failed",
        message: pluginSignInFailure(status.failureCode),
      };
    default:
      return { kind: "error", message: "The sign-in is still open." };
  }
}

/** A refused prepare or begin, as what the person can do about it. */
export function pluginSignInRefusal(
  reason: string | undefined,
  fallback: string,
): Exclude<PluginSignInEnd, { kind: "completed" }> {
  if (reason === "plugin-account-link-required")
    return {
      kind: "account-link-required",
      message:
        "Sign in to your Opensteer account on the computer your agents run on before you sign in from here.",
    };
  if (reason === "plugin-consent-changed")
    return {
      kind: "review-changed",
      message: "This plugin changed what it asks for. Check it again, then sign in.",
    };
  if (reason === "account-link-mismatch")
    return { kind: "failed", message: pluginSignInFailure("account-link-mismatch") };
  return {
    kind: "error",
    message: fallback,
  };
}

/* ---- One sign-in, step by step ---- */

/** How the last sign-in ended, kept while the next one is made ready. */
type PluginSignInSetback = Exclude<PluginSignInEnd, { kind: "completed" }>;
export type PluginSignInState =
  | { readonly step: "preparing"; readonly setback?: PluginSignInSetback }
  | {
      readonly step: "choosing";
      readonly choices: PluginSignInChoices;
      readonly setback?: PluginSignInSetback;
      readonly issue?: string;
    }
  | {
      readonly step: "starting";
      readonly choices: PluginSignInChoices;
      readonly method: PluginSignInMethod;
    }
  | {
      readonly step: "waiting";
      readonly choices: PluginSignInChoices;
      readonly method: PluginSignInMethod;
      /** Whether an app of the person's own is signing in. */
      readonly own: boolean;
      readonly attemptId: PluginAttemptId;
      readonly expiresAt: string;
      readonly cancelling: boolean;
      readonly issue?: string;
      readonly statusFailed?: boolean;
    }
  | { readonly step: "completed"; readonly account: string }
  /** No sign-in could be made ready; asking again may. */
  | { readonly step: "unavailable"; readonly setback: PluginSignInSetback };

export interface PluginSignInPick {
  readonly method: PluginSignInMethod;
  /** The codes of an app the person registered, kept for its service once they sign in. */
  readonly ownApp?: { readonly clientId: string; readonly clientSecret?: string };
}

export class PluginSignInFlow {
  readonly #client: PluginSignInClient;
  readonly #surface: PluginSignInSurface;
  readonly #target: PluginRequirementTarget;
  readonly #providerName: string;
  readonly #pollIntervalMilliseconds: number | undefined;
  readonly #listeners = new Set<() => void>();
  #state: PluginSignInState = { step: "preparing" };
  #stopReading: (() => void) | null = null;
  #statusRead: ClientRead<PluginOAuthStatus> | null = null;
  #closed = false;
  #generation = 0;
  #scope: string | null = null;

  constructor(options: {
    readonly client: PluginSignInClient;
    readonly surface: PluginSignInSurface;
    readonly target: PluginRequirementTarget;
    readonly providerName: string;
    readonly pollIntervalMilliseconds?: number;
  }) {
    this.#client = options.client;
    this.#surface = options.surface;
    this.#target = options.target;
    this.#providerName = options.providerName;
    this.#pollIntervalMilliseconds = options.pollIntervalMilliseconds;
  }

  getState(): PluginSignInState {
    return this.#state;
  }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  #set(state: PluginSignInState, generation = this.#generation) {
    if (this.#closed || generation !== this.#generation) return;
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }

  #currentScope() {
    return clientScopeKey(this.#client.connection.getSnapshot().scope);
  }

  #action<T>(words: Omit<ClientActionSpec<void, T>, "key">) {
    return createClientAction(this.#client, { key: words.label, ...words });
  }

  /**
   * A fresh connection. Every sign-in uses one up, so the next is made ready as soon as one ends
   * and trying again is a single press; `setback` is how it ended, for the person to read.
   */
  prepare(setback?: PluginSignInSetback): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#stopReading?.();
    const generation = ++this.#generation;
    const last = setback ? { setback } : {};
    this.#set({ step: "preparing", ...last }, generation);
    const command = {
      type: "plugin.authorization.prepare" as const,
      idempotencyKey: mutationIdempotencyKey("plugin-auth-prepare"),
      input: {
        plugin: this.#target.pluginId,
        requirement: this.#target.requirement,
        scope: this.#target.scope,
      },
    };
    const resource = createClientRead(this.#client, {
      key: command.idempotencyKey,
      label: "sign-in options",
      read: async () => {
        const result = await this.#client.dispatch(command);
        if (result.type !== "plugin.authorization.prepare")
          throw new Error("The Host answered a different command.");
        return pluginSignInChoices(result, this.#providerName);
      },
    });
    return new Promise<void>((resolve) => {
      let unsubscribe: (() => void) | undefined;
      const stop = () => {
        unsubscribe?.();
        resource.dispose();
        if (this.#stopReading === stop) this.#stopReading = null;
        resolve();
      };
      this.#stopReading = stop;
      unsubscribe = resource.subscribe(() => {
        const state = resource.getSnapshot();
        if (state.status !== "ready" && state.status !== "failed") return;
        stop();
        this.#scope = clientScopeKey(this.#client.connection.getSnapshot().scope);
        this.#set(
          state.status === "ready"
            ? { step: "choosing", choices: state.data, ...last }
            : {
                step: "unavailable",
                setback: pluginSignInRefusal(
                  state.issue.reason,
                  presentClientIssue(state.issue).title,
                ),
              },
          generation,
        );
      });
    });
  }

  /** The sign-in is over: done, or the next one is made ready. A cancel needs no words. */
  #end(end: PluginSignInEnd, generation: number) {
    if (this.#closed || generation !== this.#generation) return;
    if (end.kind === "completed")
      this.#set({ step: "completed", account: end.account }, generation);
    else void this.prepare(end.kind === "cancelled" ? undefined : end);
  }

  /** Call from the person's click: a browser surface opens its window before anything waits. */
  start(pick: PluginSignInPick): void {
    const state = this.#state;
    if (state.step !== "choosing" || this.#scope !== this.#currentScope()) return;
    const { choices } = state;
    const generation = this.#generation;
    const { method, ownApp } = pick;
    const secret = ownApp?.clientSecret?.trim();
    const client: PluginOAuthClientChoice | null = ownApp
      ? {
          clientId: ownApp.clientId.trim(),
          ...(secret ? { clientSecret: secret } : {}),
          save: true,
        }
      : method.client;
    let launch: PluginSignInLaunch;
    const send = this.#action({
      label: "start sign-in",
      done: "started",
      happened: "sign-in started",
      execute: (_: void, signal) =>
        this.#beginCommand({
          choices,
          method,
          client,
          launch,
          signal,
        }),
    });
    const unavailable = send.preflight();
    if (unavailable) {
      send.dispose();
      const issue = outcomeMessage(unavailable);
      if (issue !== null) this.#set({ ...state, issue });
      return;
    }
    try {
      launch = this.#surface.open();
    } catch {
      send.dispose();
      this.#set({ ...state, issue: "Couldn't open the sign-in page." });
      return;
    }
    this.#set({ step: "starting", choices, method });
    void send.run(undefined).then(async (outcome) => {
      send.dispose();
      if (this.#closed || generation !== this.#generation || this.#scope !== this.#currentScope()) {
        launch.abandon();
        return;
      }
      if (outcome.kind !== "confirmed") {
        launch.abandon();
        const issue = outcomeMessage(outcome);
        if (outcome.kind === "not-sent") {
          this.#set(issue ? { step: "choosing", choices, issue } : { step: "choosing", choices });
          return;
        }
        this.#end(
          pluginSignInRefusal(outcome.issue?.reason, issue ?? "Couldn't start sign-in."),
          generation,
        );
        return;
      }
      const started = outcome.value;
      this.#set({
        step: "waiting",
        choices,
        method,
        own: ownApp !== undefined || method.app === "own",
        attemptId: started.attemptId,
        expiresAt: started.expiresAt,
        cancelling: false,
      });
      try {
        await launch.launch(started);
      } catch (error) {
        if (!this.#closed && generation === this.#generation)
          await this.cancel(
            error instanceof PluginSignInDismissed ? null : "Couldn't open the sign-in page.",
          );
      }
      if (!this.#closed && generation === this.#generation && this.#state.step === "waiting")
        this.#watchStatus(started, generation);
    });
  }

  async #beginCommand(input: {
    readonly choices: PluginSignInChoices;
    readonly method: PluginSignInMethod;
    readonly client: PluginOAuthClientChoice | null;
    readonly launch: PluginSignInLaunch;
    readonly signal: AbortSignal;
  }): Promise<PluginOAuthStart> {
    const { choices, launch, signal } = input;
    const route = await launch.route();
    signal.throwIfAborted();
    if (this.#closed) throw new DOMException("The sign-in view closed.", "AbortError");
    const command = {
      type: "plugin.authorization.begin" as const,
      idempotencyKey: mutationIdempotencyKey(`plugin-auth-begin:${choices.connection}`),
      input: {
        connection: choices.connection,
        consent: choices.consent,
        method: input.method.method,
        review: input.method.review,
        ...(input.client ? { client: input.client } : {}),
        surface: this.#surface.surface,
        returnPath: route.returnPath,
        ...(route.finish ? { finish: route.finish } : {}),
        ...(route.appReturnPort === undefined ? {} : { appReturnPort: route.appReturnPort }),
      },
    };
    // On the same live connection, recover a lost answer under its original key.
    const connection = this.#client.connection.getSnapshot();
    const result = await this.#client.dispatch(command).catch((error: unknown) => {
      const current = this.#client.connection.getSnapshot();
      if (
        isHostRefusal(error) ||
        signal.aborted ||
        this.#closed ||
        current.epoch !== connection.epoch ||
        current.phase !== "ready" ||
        current.network === "offline"
      )
        throw error;
      return this.#client.dispatch(command);
    });
    if (result.type !== "plugin.authorization.begin")
      throw new Error("The Host answered a different command.");
    return result;
  }

  #watchStatus(started: PluginOAuthStart, generation: number): void {
    const resource = createClientRead(this.#client, {
      key: `plugin-sign-in:${started.attemptId}`,
      label: "authorization status",
      scopeKey: this.#scope,
      read: (signal) =>
        waitForPluginAuthorization({
          client: this.#client,
          attemptId: started.attemptId,
          expiresAt: started.expiresAt,
          signal,
          ...(this.#pollIntervalMilliseconds === undefined
            ? {}
            : { pollIntervalMilliseconds: this.#pollIntervalMilliseconds }),
        }),
    });
    this.#statusRead = resource;
    const unsubscribe = resource.subscribe(() => {
      const status = resource.getSnapshot();
      const state = this.#state;
      if (state.step !== "waiting") return;
      if (status.status === "ready") {
        this.#stopReading?.();
        this.#end(pluginSignInEnd(status.data, state.own), generation);
      } else {
        const { statusFailed: _error, ...waiting } = state;
        if (status.status === "failed") this.#set({ ...waiting, statusFailed: true }, generation);
        else if (state.statusFailed) this.#set(waiting, generation);
      }
    });
    this.#stopReading = () => {
      unsubscribe();
      resource.dispose();
      this.#statusRead = null;
      this.#stopReading = null;
    };
  }

  retryStatus(): void {
    void this.#statusRead?.refresh();
  }

  /**
   * Ends the open sign-in at the Host. A proof already delivered may have
   * finished it first, and then the Host's answer says so.
   */
  async cancel(reason: string | null = null): Promise<void> {
    const state = this.#state;
    if (state.step !== "waiting" || state.cancelling || this.#scope !== this.#currentScope())
      return;
    const generation = this.#generation;
    const { issue: _issue, ...clean } = state;
    this.#set({ ...clean, cancelling: true }, generation);
    const action = this.#action({
      label: "cancel sign-in",
      done: "cancelled",
      happened: "sign-in was cancelled",
      execute: async () => {
        const result = await this.#client.dispatch({
          type: "plugin.authorization.cancel",
          idempotencyKey: `plugin-auth-cancel:${state.attemptId}`,
          attemptId: state.attemptId,
        });
        if (
          result.type !== "plugin.authorization.cancel" ||
          !authorizationTerminalStatuses.has(result.status)
        )
          throw new Error("The Host didn't report how sign-in ended.");
        return pluginSignInEnd(result, state.own);
      },
    });
    const outcome = await action.run(undefined);
    action.dispose();
    const current = this.getState();
    if (
      current.step !== "waiting" ||
      current.attemptId !== state.attemptId ||
      this.#scope !== this.#currentScope()
    )
      return;
    if (outcome.kind === "confirmed") {
      this.#stopReading?.();
      const end = outcome.value;
      this.#end(
        reason && end.kind === "cancelled" ? { kind: "error", message: reason } : end,
        generation,
      );
      return;
    }
    const issue = outcomeMessage(outcome);
    this.#set({ ...current, cancelling: false, ...(issue === null ? {} : { issue }) }, generation);
  }

  /** Stops watching. The sign-in itself carries on at the Host. */
  close(): void {
    this.#closed = true;
    this.#stopReading?.();
    this.#listeners.clear();
  }
}

function outcomeMessage(outcome: ActionOutcome<unknown>): string | null {
  return outcome.kind !== "confirmed" && outcome.issue
    ? presentClientIssue(outcome.issue).title
    : null;
}

/** Keeps an app of the person's own, in place of any they had for that service. */
export async function savePluginOwnApp(
  client: PluginSignInHost,
  app: { readonly issuer: string; readonly clientId: string; readonly clientSecret?: string },
) {
  const secret = app.clientSecret?.trim();
  const result = await client.dispatch({
    type: "plugin.oauthApp.save",
    idempotencyKey: mutationIdempotencyKey("plugin-own-app"),
    input: {
      issuer: app.issuer,
      clientId: app.clientId.trim(),
      ...(secret ? { clientSecret: secret } : {}),
    },
  });
  if (result.type !== "plugin.oauthApp.save")
    throw new Error("The Host answered a different command.");
}

/** Goes back to Opensteer's app for that service. Accounts signed in with this one keep working. */
export async function removePluginOwnApp(client: PluginSignInHost, app: string) {
  const result = await client.dispatch({
    type: "plugin.oauthApp.remove",
    idempotencyKey: mutationIdempotencyKey(`plugin-oauth-app:${app}`),
    client: app,
  });
  if (result.type !== "plugin.oauthApp.remove")
    throw new Error("The Host answered a different command.");
}
