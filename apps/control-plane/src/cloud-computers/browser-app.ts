import { createHash, randomUUID } from "node:crypto";
import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import {
  type AccountSignInProvider,
  nativeOAuthRedirectSchemeOf,
  NativeOAuthClientIdSchema,
  NativeOAuthRedirectUriSchema,
  opensteerAccountNativeOAuthClients,
} from "@opensteer/core";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sql, type Kysely } from "kysely";
import { z } from "zod";
import type { ControlPlaneAuthenticator } from "../auth/auth.js";
import { deleteRefreshTokens } from "../auth/refresh-tokens.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { deletePendingNativeAuthorizations } from "../database/store.js";
import { ControlPlaneError } from "../server/errors.js";
import {
  eraseBrowserInput,
  makeBrowserInput,
  nameBrowserInput,
  openingProof,
  type CloudBrowsers,
  type ListedBrowser,
} from "./cloud-browser.js";
import { BrowserTermsSchema, type BrowserOnly } from "./browser-only.js";

/**
 * Native apps of the service's owner, beside Opensteer's own, in which a person uses the browser of
 * their own Cloud Computer. Which ones there are is a private setting. Without it there is no such
 * client, no scope and no route.
 *
 * The one thing their sign-in is good for. No agent, Home or other app can hold it: a token has it
 * only when it was issued to one of these apps, and such a token is refused everywhere else
 * (`ControlPlaneAuthenticator.authenticate`).
 */
export const browserAppScope = "browser:open";
export const browserAppScopes = [browserAppScope, "offline_access"] as const;

const browserAppSchema = z.strictObject({
  clientId: NativeOAuthClientIdSchema,
  /** What the person is asked to allow. */
  name: z.string().trim().min(1).max(80),
  redirectUri: NativeOAuthRedirectUriSchema,
  /** Also accept a loopback redirect on a port chosen at sign-in (RFC 8252 §7.3). */
  loopback: z.literal(true).optional(),
  /** Signs everybody out of it, for good. Nothing else does: one left out is only paused. */
  ended: z.literal(true).optional(),
});
export type BrowserApp = z.infer<typeof browserAppSchema>;

const loopbackPath = "/oauth/account-callback";

function redirectUris(app: BrowserApp) {
  return app.loopback ? [app.redirectUri, `http://127.0.0.1${loopbackPath}`] : [app.redirectUri];
}

/** Whether an app would take its answer on the person's computer, on whichever port. */
export function answersOnLoopback(redirectUri: string): boolean {
  return /^\s*http:/iu.test(redirectUri) && redirectUri.includes(loopbackPath);
}

/** A redirect scheme belongs to one installed app, so no two clients may share one. */
export const BrowserAppsSchema = z
  .array(browserAppSchema)
  .min(1)
  .max(8)
  .refine((apps) => {
    const scheme = (app: BrowserApp) => nativeOAuthRedirectSchemeOf(app.redirectUri);
    const ids = opensteerAccountNativeOAuthClients.map((client) => client.clientId);
    const schemes = opensteerAccountNativeOAuthClients.flatMap((client) =>
      client.redirectUris.map(nativeOAuthRedirectSchemeOf),
    );
    return (
      new Set([...ids, ...apps.map((app) => app.clientId)]).size === ids.length + apps.length &&
      new Set([...schemes, ...apps.map(scheme)]).size === new Set(schemes).size + apps.length
    );
  }, "Each app needs a client ID and a redirect scheme of its own");

// Not Opensteer's own apps' reference. An Account from before this one retires every client under
// that reference it does not know, and signs its people out; it leaves these alone.
const browserAppReference = "browser-app:";
export const isBrowserAppReference = (referenceId: string | null) =>
  referenceId?.startsWith(browserAppReference) === true;

/**
 * Registers the apps the settings name, and ends every sign-in of one they say has ended. One they
 * leave out keeps its sign-ins, so a slip of the pen, or an instance started with older settings,
 * signs nobody out. Answers how many of those there are.
 */
export async function ensureBrowserApps(
  database: Kysely<ControlPlaneDatabaseSchema>,
  issuer: URL,
  apps: readonly BrowserApp[],
) {
  const ids = apps.map((app) => app.clientId);
  const left = await database.transaction().execute(async (tx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended('opensteer:browser-app-clients', 0))`.execute(
      tx,
    );
    const known = await tx
      .selectFrom("oauthClients")
      .select(["id", "clientId", "referenceId", "disabled", "name", "redirectUris"])
      .where((eb) =>
        eb.or([
          eb("referenceId", "like", `${browserAppReference}%`),
          eb("clientId", "=", sql<string>`any(${ids}::text[])`),
        ]),
      )
      .orderBy("id")
      .execute();
    if (known.some((client) => !isBrowserAppReference(client.referenceId)))
      throw new ControlPlaneError(
        "conflict",
        "A configured browser app's client ID is already owned by another client",
      );
    const now = new Date();
    // A code goes where the app was when it was made, and a consent is to the name the person read,
    // so neither outlives a change of them. Who is signed in stays so: such a change is no ending.
    // Whoever fears for the old callback says `ended`, which takes the sign-ins too (below).
    const changed = apps
      .filter((app) => {
        const before = known.find((client) => client.clientId === app.clientId);
        return (
          before &&
          (app.ended ||
            before.name !== app.name ||
            JSON.stringify(before.redirectUris) !== JSON.stringify(redirectUris(app)))
        );
      })
      .map((app) => app.clientId);
    // The codes before the clients, as every writer of both takes them. Nothing else writes these
    // clients, and the lock above keeps a second start out.
    for (const clientId of changed) await deletePendingNativeAuthorizations(tx, clientId, now);
    await tx
      .selectFrom("oauthClients")
      .select("id")
      .where("id", "=", sql<string>`any(${known.map(({ id }) => id)}::text[])`)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
    for (const app of apps) {
      const values = {
        clientSecret: null,
        disabled: app.ended === true,
        skipConsent: false,
        enableEndSession: false,
        subjectType: "public",
        scopes: JSON.stringify(browserAppScopes),
        userId: null,
        updatedAt: now,
        name: app.name,
        uri: issuer.origin,
        icon: null,
        contacts: null,
        tos: null,
        policy: null,
        softwareId: "browser-app",
        softwareVersion: null,
        softwareStatement: null,
        redirectUris: JSON.stringify(redirectUris(app)),
        postLogoutRedirectUris: null,
        tokenEndpointAuthMethod: "none",
        grantTypes: JSON.stringify(["authorization_code", "refresh_token"]),
        responseTypes: JSON.stringify(["code"]),
        applicationType: "native",
        requirePkce: true,
        referenceId: browserAppReference + app.clientId,
        metadata: { managedBy: "opensteer-control-plane", kind: "browser-app" },
      } as const;
      await tx
        .insertInto("oauthClients")
        .values({ id: `oac_${randomUUID()}`, clientId: app.clientId, createdAt: now, ...values })
        .onConflict((conflict) => conflict.column("clientId").doUpdateSet(values))
        .execute();
    }
    for (const clientId of changed)
      await tx.deleteFrom("oauthConsents").where("clientId", "=", clientId).execute();
    for (const { clientId, ended } of apps)
      if (ended)
        await tx.deleteFrom("oauthAccessTokens").where("clientId", "=", clientId).execute();
    return known.filter((client) => !client.disabled && !ids.includes(client.clientId)).length;
  });
  // On every start, so one cut short here is finished by the next, whatever the settings say then.
  const ended = await database
    .selectFrom("oauthClients")
    .select("clientId")
    .where("referenceId", "like", `${browserAppReference}%`)
    .where("disabled", "=", true)
    .execute();
  for (const { clientId } of ended) await deleteRefreshTokens(database, { clientId });
  return left;
}

interface AppSignIn {
  readonly provider: AccountSignInProvider | null;
  readonly accountId: ControlPlaneAccountId;
  readonly clientId: string;
  readonly authorizationCodeId: string;
  readonly signedInAt: Date;
}
/** What backs the app's sign-in at this Opensteer's browser: one row through every renewal. */
async function grantOf(
  database: Kysely<ControlPlaneDatabaseSchema>,
  signIn: AppSignIn,
  deploymentId: string,
) {
  const { accountId, clientId, authorizationCodeId } = signIn;
  const live = await database
    .selectFrom("oauthRefreshToken")
    .select("expiresAt")
    .where("userId", "=", accountId)
    .where("clientId", "=", clientId)
    .where("authorizationCodeId", "=", authorizationCodeId)
    .where("revoked", "is", null)
    .orderBy("expiresAt", "desc")
    .executeTakeFirst();
  if (!live) return;
  const grantId =
    "app_" +
    createHash("sha256")
      .update(JSON.stringify([clientId, authorizationCodeId, deploymentId]))
      .digest("base64url");
  await database
    .insertInto("cloudBrowserGrants")
    .values({
      grantId,
      deploymentId,
      sessionId: null,
      nativeClientId: clientId,
      authorizationCodeId,
    })
    .onConflict((conflict) => conflict.column("grantId").doNothing())
    .execute();
  return { grantId, expiresAt: live.expiresAt };
}

const signedOut = { signedOut: true } as const;
const nothing = z.strictObject({});
const browserId = z.string().min(1).max(255);
const oneOf = z.strictObject({ browserId: browserId.optional() });
const openInput = oneOf.extend({ proof: openingProof });
const waitInput = z.strictObject({ join: z.boolean() });
const deleteInput = z.strictObject({ everything: z.literal(true) });
/** The version of the terms the app showed, which the person agreed to. */
const enterInput = z.union([
  z.strictObject({ terms: BrowserTermsSchema }),
  z.strictObject({
    terms: BrowserTermsSchema,
    adult: z.literal(true),
    usResident: z.literal(true),
  }),
]);

/** What such an app asks: whether the person may have a browser and to come in, which browsers there
 * are, to make, name and erase one, whether one can be opened, how it goes out, to open it, to sign
 * out. Without an ID it means the main one. */
export function registerBrowserAppRoutes(
  app: FastifyInstance,
  options: {
    readonly apps: readonly BrowserApp[];
    readonly authenticator: Pick<ControlPlaneAuthenticator, "authenticate">;
    readonly browsers: CloudBrowsers;
    readonly browserOnly: BrowserOnly;
    readonly database: Kysely<ControlPlaneDatabaseSchema>;
    readonly allow: (accountId: string, request: FastifyRequest) => boolean;
  },
) {
  const { authenticator, browserOnly, browsers, database } = options;
  const route = <Input>(
    method: "GET" | "POST",
    path: string,
    input: z.ZodType<Input>,
    answer: (signIn: AppSignIn, reply: FastifyReply, input: Input) => Promise<unknown>,
  ) =>
    app.route({
      method,
      url: `/v1/cloud-browser/${path}`,
      bodyLimit: 1024,
      handler: async (request, reply) => {
        void reply.header("cache-control", "no-store");
        const { authorization } = request.headers;
        // Only the app's own token. A browser's cookie is never read here.
        if (!authorization?.startsWith("Bearer ")) return reply.callNotFound();
        let signIn: AppSignIn;
        try {
          const principal = await authenticator.authenticate(new Headers({ authorization }), {
            scope: browserAppScope,
            signedInAt: true,
          });
          if (!principal.nativeGrant || !principal.signedInAt) return reply.callNotFound();
          // Paused: this instance's settings do not name it. Its sign-in waits for them.
          if (!options.apps.some((app) => app.clientId === principal.nativeGrant?.clientId))
            return reply.callNotFound();
          signIn = {
            accountId: principal.accountId,
            provider: principal.signInProvider ?? null,
            signedInAt: principal.signedInAt,
            ...principal.nativeGrant,
          };
        } catch (error) {
          if (!(error instanceof ControlPlaneError)) throw error;
          // Somebody else's token learns nothing, not even that there is such a route.
          if (error.code === "forbidden") return reply.callNotFound();
          if (error.code === "unauthorized") return reply.code(401).send(signedOut);
          throw error;
        }
        if (!options.allow(signIn.accountId, request))
          return reply.code(429).header("retry-after", "60").send();
        if (method === "POST") nothing.parse(request.query);
        return answer(signIn, reply, input.parse(method === "GET" ? request.query : request.body));
      },
    });
  // Why it cannot open: the computer is gone, or it is there and not to be used now.
  const refusal = (computer: Awaited<ReturnType<CloudBrowsers["ofAccount"]>>) =>
    !computer?.current
      ? ({ closed: true } as const)
      : !computer.usable
        ? ({ notEntitled: true } as const)
        : undefined;

  type Computer = NonNullable<Awaited<ReturnType<CloudBrowsers["ofAccount"]>>>;
  const shown = ({ browserId, main, name, colour, erased }: ListedBrowser, usable: boolean) => ({
    browserId,
    main,
    ...(name === undefined ? {} : { name }),
    colour,
    state: erased ? "erased" : usable ? "ready" : "unavailable",
  });
  /** One browser, as the list says it. */
  const answered = async (deploymentId: string, browserId: string, usable: boolean) => {
    const browser = (await browsers.list(deploymentId)).find((one) => one.browserId === browserId);
    return browser ? { browser: shown(browser, usable) } : ({ closed: true } as const);
  };
  /** Changes a list: refused as opening is, and answered as the list says it. */
  const change = async (
    computer: Computer | undefined,
    reply: FastifyReply,
    act: (
      deploymentId: string,
    ) => Promise<
      { browser: { browserId: string } } | { closed: true } | { noRoom: true; limit: number }
    >,
  ) => {
    if (!computer) return reply.callNotFound();
    const refused = refusal(computer);
    if (refused) return refused;
    const answer = await act(computer.deploymentId!);
    return "browser" in answer
      ? answered(computer.deploymentId!, answer.browser.browserId, true)
      : answer;
  };
  // Of somebody who has no browser the routes below know nothing, as ever: these say why.
  route("GET", "access", nothing, ({ accountId }) => browserOnly.access(accountId));
  route("POST", "enter", enterInput, async ({ accountId, provider }, reply, input) => {
    if (!("adult" in input)) return browserOnly.enter(accountId, input.terms);
    if (!provider) {
      browserOnly.refuseSignup();
      return reply.code(403).send({ signInRequired: true });
    }
    if (!(await browserOnly.signup(accountId, provider, input))) browserOnly.refuseSignup();
    return browserOnly.access(accountId);
  });
  route("POST", "waiting", waitInput, ({ accountId }, _reply, { join }) =>
    browserOnly.wait(accountId, join),
  );
  route("POST", "delete", deleteInput, ({ accountId }) => browserOnly.delete(accountId));
  route("GET", "data", nothing, ({ accountId }, reply) => {
    void reply.header("content-disposition", 'attachment; filename="my-data.json"');
    return browserOnly.data(accountId);
  });
  route("GET", "browsers", nothing, async ({ accountId }, reply) => {
    const computer = await browsers.ofAccount(accountId);
    if (!computer) return reply.callNotFound();
    if (!computer.current || !computer.deploymentId) return { browsers: [], limit: 1, room: 0 };
    const [list, room] = await Promise.all([
      browsers.list(computer.deploymentId),
      browsers.room(computer.deploymentId),
    ]);
    // An app shows the way to erase one only where it is: an earlier Account has none.
    return {
      browsers: list.map((browser) => shown(browser, computer.usable)),
      canErase: true,
      ...room,
    };
  });
  route("POST", "browsers", makeBrowserInput, async ({ accountId }, reply, input) =>
    change(await browsers.ofAccount(accountId), reply, (id) => browsers.make(id, input)),
  );
  route("POST", "browsers/name", nameBrowserInput, async ({ accountId }, reply, input) =>
    change(await browsers.ofAccount(accountId, input.browserId), reply, (id) =>
      browsers.rename(id, input),
    ),
  );
  // Never the main one. Asked of the computer and not of the browser, so that a second time is
  // answered as the first; and also while nothing can be opened, for what is in it stays theirs.
  route("POST", "browsers/erase", eraseBrowserInput, async ({ accountId }, reply, input) => {
    const computer = await browsers.ofAccount(accountId);
    if (!computer) return reply.callNotFound();
    const { current, deploymentId } = computer;
    if (!current || !deploymentId) return { closed: true };
    const answer = await browsers.erase(deploymentId, input.browserId);
    if ("closed" in answer) return answer;
    // It is erased for good from here on, whether or not its disk is empty yet.
    return answered(deploymentId, input.browserId, computer.usable);
  });
  route("GET", "status", oneOf, async ({ accountId }, reply, { browserId }) => {
    const computer = await browsers.ofAccount(accountId, browserId);
    if (!computer) return reply.callNotFound();
    return {
      entitled: computer.usable,
      hasBrowser: computer.opened,
      closed: !computer.current,
      label: computer.email,
    };
  });
  route("GET", "exit", oneOf, async ({ accountId }, reply, { browserId }) => {
    const computer = await browsers.ofAccount(accountId, browserId);
    if (!computer) return reply.callNotFound();
    return (
      refusal(computer) ?? {
        setting: computer.exitDevice
          ? { kind: "device", ...computer.exitDevice }
          : { kind: "proxy", source: "managed" },
      }
    );
  });
  // This sign-in and no other. The browser pass ends its open pages.
  route("POST", "end", nothing, async ({ authorizationCodeId }) => {
    await deleteRefreshTokens(database, { authorizationCodeId });
    return { ended: true };
  });
  route("POST", "open", openInput, async (signIn, reply, { browserId, proof }) => {
    const computer = await browsers.ofAccount(signIn.accountId, browserId);
    if (!computer) return reply.callNotFound();
    const refused = refusal(computer);
    if (refused) return refused;
    const grant = await grantOf(database, signIn, computer.deploymentId!);
    if (!grant) return reply.code(401).send(signedOut);
    const answer = await browsers.open(
      computer.deploymentId!,
      {
        deviceSessionId: grant.grantId,
        grantId: grant.grantId,
        signedInAt: signIn.signedInAt.toISOString(),
        expiresAt: grant.expiresAt.toISOString(),
        proof,
      },
      browserId,
    );
    if ("signedOut" in answer) return reply.code(401).send(signedOut);
    // It may have been suspended or deleted while the browser service answered.
    if ("closed" in answer)
      return refusal(await browsers.ofAccount(signIn.accountId, browserId)) ?? answer;
    return "waiting" in answer
      ? { ...answer, retryAfterMs: answer.waiting === "full" ? 5000 : 1000 }
      : answer;
  });
}
