import { changePlanPath } from "../billing/computer-plan-page.js";
import { randomUUID } from "node:crypto";
import {
  CloudComputerIdSchema,
  CloudComputerTimeZoneSchema,
  ControlPlaneAccountIdSchema,
  cloudWords,
  personalLinuxStatus,
  type CloudComputerDeletion,
  type CloudComputerView,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import type { BrowserPageFonts } from "@opensteer/shared/browserPage";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { parseForm, requireExactOrigin } from "../portal/browser-http.js";
import { browserPagePolicyWithScript, sendBrowserPage, type SignInLinks } from "../portal/pages.js";
import type { PortalSession } from "../portal/portal-sessions.js";
import { ControlPlaneError } from "../server/errors.js";
import { agreementFor } from "./before-you-start.js";
import { readLinuxForm } from "./portal-linux-settings.js";
import {
  cloudComputerActionPortalPath,
  cloudComputerAgreementBody,
  cloudComputerAgreePortalPath,
  cloudComputerBillingPortalPath,
  cloudComputerCheckoutBody,
  cloudComputerCheckoutPortalPath,
  cloudComputerLandingBody,
  cloudComputerLineBody,
  cloudComputerLinePortalPath,
  cloudComputerOtherAddressBody,
  cloudComputerPortalPath,
  cloudComputerPaymentBody,
  planConfirmationBody,
  cloudComputerRefusal,
  cloudComputerSettingsAnchor,
  cloudComputerSetupBody,
  cloudComputerStartBody,
  cloudComputerStartPortalPath,
  cloudComputerUnavailableBody,
  cloudComputerWorkspaceAnchor,
  cloudComputerWorkspacePortalPath,
  type CloudComputerLanding,
  type CloudComputerPageAccount,
  type CloudComputerRefusal,
} from "./portal-pages.js";
import type { CloudComputerStore } from "./store.js";
import { waitingLine } from "./waiting-line.js";

/** How often a page still being set up asks the browser to load it again, in seconds. */
export const cloudComputerPreparingRefreshSeconds = 5;
const titles = cloudWords("cloud.web.title");
const CheckoutFormSchema = z.strictObject({
  requestId: z.uuid(),
  plan: z.string().max(40).optional(),
  version: z.string().length(64).optional(),
  copyAhead: z.literal("1").optional(),
  personalLinux: z.literal("1").optional(),
  // An older browser can know a zone this server doesn't. It can still check out.
  timeZone: CloudComputerTimeZoneSchema.optional().catch(undefined),
  renew: CloudComputerIdSchema.optional(),
});
const ActionFormSchema = z.strictObject({ id: z.string().max(64) });
const DeleteFormSchema = z.strictObject({ id: z.string().max(64), confirm: z.string().max(64) });
const CheckoutQuerySchema = z.object({ checkout: z.uuid().optional() }).loose();
const AgreeFormSchema = z.strictObject({ version: z.string().max(64) });
const LineFormSchema = z.strictObject({ action: z.enum(["join", "leave"]) });
const manageQuery = "manage";
/** On the link in an invitation's mail. It says only that the person came by one. */
const invitedQuery = "invited";
const asks = (request: FastifyRequest, query: string) =>
  Object.hasOwn((request.query ?? {}) as object, query);
const cameInvited = (request: FastifyRequest) => asks(request, invitedQuery);

/**
 * The Opensteer website's Cloud Computer pages, over the same store as the Account API.
 * Checkout and billing are taken only from this signed-in website session, never from an
 * app's token, so the apps open these pages in a browser. What a page shows is always
 * read from the store; nothing a URL carries decides it.
 */
export function registerCloudComputerPortal(
  app: FastifyInstance,
  options: {
    /** The account page, each page's way back. */
    readonly accountPath: string;
    readonly cloudComputers: CloudComputerStore | undefined;
    /** The page for one that was just started and doesn't answer yet; null for any other. */
    readonly starting?: (
      reply: FastifyReply,
      session: PortalSession,
      computer: CloudComputerView,
    ) => Promise<string | null>;
    /** Where this person opens a Home, found by its pinned deployment; null when unknown. */
    readonly openHome?: (
      account: ControlPlaneAccountId,
      deploymentId: DeploymentId,
    ) => Promise<string | null>;
    readonly fonts: BrowserPageFonts | undefined;
    readonly guard: (request: FastifyRequest) => void;
    readonly portalOrigin: URL;
    readonly readSession: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<PortalSession | undefined>;
    /** The sign-ins offered, for the first page's own buttons. */
    readonly signIn: Omit<SignInLinks, "returnPath" | "signInPath">;
    readonly signInPath: string;
    /** Where Opensteer for a person's own computer downloads from. */
    readonly downloadUrl: string | undefined;
    /** Signing this browser out, where "Switch account" posts. */
    readonly signOutPath: string;
  },
): void {
  const { cloudComputers, fonts, guard, portalOrigin, readSession } = options;

  app.get(cloudComputerPortalPath, async (request, reply) => {
    guard(request);
    void reply.header("cache-control", "no-store");
    if (!cloudComputers) return unavailable(reply);
    const session = await readSession(request, reply);
    const checkout = CheckoutQuerySchema.safeParse(request.query ?? {});
    const purchase =
      session && checkout.success && checkout.data.checkout
        ? await cloudComputers.checkoutStatus(accountOf(session), checkout.data.checkout)
        : undefined;
    if (session && purchase?.status === "open") {
      // Follow the same checkout until the Account has a result. Reloading this GET
      // neither starts another purchase nor treats a return from Stripe as proof.
      void reply.header("refresh", String(cloudComputerPreparingRefreshSeconds));
      return sendBrowserPage(reply, {
        body: cloudComputerPaymentBody(pageAccount(session)),
        fonts,
        title: titles,
      });
    }
    if (cloudComputers.preview && !session)
      return sendBrowserPage(reply, {
        body: cloudComputerStartBody({
          preview: cloudComputers.preview,
          signIn: signInTo(cameInvited(request)),
        }),
        fonts,
        title: titles,
      });
    if (cloudComputers.preview && session && !purchase) {
      const account = accountOf(session);
      if (!asks(request, manageQuery) && (await mustAgree(cloudComputers, account)))
        return reply.redirect(cloudComputerAgreePortalPath, 303);
      const [computers, offer] = await Promise.all([
        cloudComputers.listForAccount(account),
        cloudComputers.offerFor(account),
      ]);
      // While an earlier one is still being deleted, how far that is comes first.
      const deletion = computers[0]?.deletion;
      const deleting = deletion !== undefined && !deletion.storedBackupDataRemovedAt;
      if (!currentComputer(computers) && !deleting && !offer)
        return cameInvited(request)
          ? sendBrowserPage(reply, {
              body: cloudComputerOtherAddressBody({
                account: pageAccount(session),
                signIn: signInTo(true),
              }),
              fonts,
              title: titles,
            })
          : renderLine(reply, cloudComputers, session, computers[0]?.given ? deletion : undefined);
    }
    return renderLanding(reply, cloudComputers, session, {
      refusal: null,
      followStart: !asks(request, manageQuery),
      setupId: purchase?.status === "completed" ? purchase.setupId : null,
      notice: purchase?.status === "completed" ? cloudWords("cloud.web.checkout.paid") : null,
    });
  });

  // Back from a sign-in on the first page: `/` opens their computer, or shows it being made.
  app.get(cloudComputerStartPortalPath, async (request, reply) => {
    guard(request);
    void reply.header("cache-control", "no-store");
    if (!cloudComputers) return unavailable(reply);
    const session = await readSession(request, reply);
    const page = `${cloudComputerPortalPath}${cameInvited(request) ? `?${invitedQuery}` : ""}`;
    if (!session) return reply.redirect(page, 303);
    const current = currentComputer(await cloudComputers.listForAccount(accountOf(session)));
    // One that waits beside an Opensteer of theirs says so on its own page.
    return reply.redirect(current && current.status !== "waiting-for-opensteer" ? "/" : page, 303);
  });

  app.get(cloudComputerAgreePortalPath, async (request, reply) => {
    guard(request);
    void reply.header("cache-control", "no-store");
    if (!cloudComputers) return unavailable(reply);
    const session = await readSession(request, reply);
    if (!session) return signIn(reply, cloudComputerAgreePortalPath);
    const standing = await cloudComputers.beforeStart(accountOf(session));
    const preview = standing && (await cloudComputers.previewOf(standing.id));
    if (
      !preview ||
      standing.agreedTo === agreementFor(preview.includedAi, preview.ownBrowser).version
    )
      return reply.redirect("/", 303);
    return sendBrowserPage(reply, {
      body: cloudComputerAgreementBody({ account: pageAccount(session), preview }),
      fonts,
      title: titles,
    });
  });

  app.post(cloudComputerAgreePortalPath, { bodyLimit: 256 }, async (request, reply) => {
    guard(request);
    void reply.header("cache-control", "no-store");
    requireExactOrigin(request, portalOrigin.origin);
    if (!cloudComputers) return unavailable(reply);
    const session = await readSession(request, reply);
    if (!session) return signIn(reply, cloudComputerAgreePortalPath);
    const { version } = AgreeFormSchema.parse(parseForm(request.body));
    const account = accountOf(session);
    const standing = await cloudComputers.beforeStart(account);
    if (!standing) return reply.redirect("/", 303);
    // Nobody agrees to a text they weren't shown: after a new one, the page comes again.
    const { preview } = cloudComputers;
    if (version !== agreementFor(preview?.includedAi, standing.ownBrowser).version)
      return reply.redirect(cloudComputerAgreePortalPath, 303);
    await cloudComputers.browserOnly.agree(account, version, standing.given);
    return reply.redirect("/", 303);
  });

  app.post(cloudComputerLinePortalPath, { bodyLimit: 256 }, async (request, reply) => {
    guard(request);
    void reply.header("cache-control", "no-store");
    requireExactOrigin(request, portalOrigin.origin);
    if (!cloudComputers) return unavailable(reply);
    const session = await readSession(request, reply);
    if (!session) return signIn(reply, cloudComputerPortalPath);
    const { action } = LineFormSchema.parse(parseForm(request.body));
    if (cloudComputers.preview)
      await waitingLine(cloudComputers)?.stand(accountOf(session), action === "join");
    return reply.redirect(cloudComputerPortalPath, 303);
  });

  app.get(cloudComputerCheckoutPortalPath, async (request, reply) => {
    guard(request);
    void reply.header("cache-control", "no-store");
    if (!cloudComputers) return unavailable(reply);
    const session = await readSession(request, reply);
    if (!session) return signIn(reply, cloudComputerCheckoutPortalPath);
    const current = currentComputer(await cloudComputers.listForAccount(accountOf(session)));
    // Nothing to buy while one is set up or running: its own page says where it stands.
    if (current ? !current.canResubscribe : !(await cloudComputers.offerFor(accountOf(session))))
      return reply.redirect(cloudComputerPortalPath, 303);
    return renderCheckout(reply, session, cloudComputers, current, null);
  });

  app.post(cloudComputerCheckoutPortalPath, async (request, reply) => {
    guard(request);
    void reply.header("cache-control", "no-store");
    requireExactOrigin(request, portalOrigin.origin);
    if (!cloudComputers) return unavailable(reply);
    const session = await readSession(request, reply);
    if (!session) return signIn(reply, cloudComputerCheckoutPortalPath);
    const current = currentComputer(await cloudComputers.listForAccount(accountOf(session)));
    const offer = current ? null : await cloudComputers.offerFor(accountOf(session));
    if (current ? !current.canResubscribe : !offer)
      return reply.redirect(cloudComputerPortalPath, 303);
    const form = CheckoutFormSchema.safeParse(parseForm(request.body));
    if (!form.success || form.data.renew !== current?.id)
      return renderCheckout(
        reply.code(400),
        session,
        cloudComputers,
        current,
        cloudComputerRefusal("bad_request", "This checkout link is incomplete. Start again."),
      );
    // A new subscription requires approval on the form the person saw. A
    // renewal keeps the existing machine even if the current offer changed.
    const { requestId, personalLinux } = form.data;
    if (Boolean(personalLinux) !== Boolean(current ? current.personalLinux : offer?.personalLinux))
      return renderCheckout(reply.code(409), session, cloudComputers, current, {
        sentence: "Review your Cloud Computer before continuing.",
        next: "Check the current offer and approve setup to continue.",
      });
    try {
      const { url } = await cloudComputers.checkout(
        accountOf(session),
        requestId,
        Boolean(personalLinux),
        form.data.timeZone,
        !current && form.data.copyAhead === "1",
        form.data.plan && form.data.version
          ? { id: form.data.plan, version: form.data.version }
          : undefined,
      );
      return reply.redirect(url, 303);
    } catch (error) {
      const refusal = refused(error);
      if (!refusal) throw error;
      return renderCheckout(
        reply.code(refusal.status),
        session,
        cloudComputers,
        current,
        refusal.refusal,
      );
    }
  });

  app.post(changePlanPath, async (request, reply) => {
    guard(request);
    void reply.header("cache-control", "no-store");
    requireExactOrigin(request, portalOrigin.origin);
    if (!cloudComputers) return unavailable(reply);
    const session = await readSession(request, reply);
    if (!session) return signIn(reply, cloudComputerPortalPath);
    const form = z
      .union([
        z.strictObject({ id: CloudComputerIdSchema, plan: z.string().max(40) }),
        z.strictObject({ id: CloudComputerIdSchema, confirm: z.uuid() }),
        z.strictObject({ id: CloudComputerIdSchema, cancel: z.uuid() }),
      ])
      .safeParse(parseForm(request.body));
    if (!form.success) throw new ControlPlaneError("bad_request", "Invalid plan change.");
    const { id } = form.data;
    const account = accountOf(session);
    try {
      if ("plan" in form.data) {
        const quote = await cloudComputers.planChanges.quote(account, id, form.data.plan);
        return sendBrowserPage(reply, {
          body: planConfirmationBody(pageAccount(session), id, quote),
          fonts,
          title: titles,
        });
      }
      if ("cancel" in form.data)
        await cloudComputers.planChanges.cancel(account, id, form.data.cancel);
      else await cloudComputers.planChanges.confirm(account, id, form.data.confirm);
      return reply.redirect(cloudComputerPortalPath, 303);
    } catch (error) {
      if (!("plan" in form.data) && (await cloudComputers.planChanges.view(account, id))?.waiting)
        return reply.redirect(cloudComputerPortalPath, 303);
      const conflict = error instanceof ControlPlaneError && error.code === "conflict";
      return renderLanding(reply.code(conflict ? 409 : 503), cloudComputers, session, {
        refusal: {
          sentence: conflict ? error.message : "We couldn’t confirm your plan change.",
          next: "Refresh to check your current plan before trying again.",
        },
        notice: null,
      });
    }
  });

  app.get(cloudComputerBillingPortalPath, async (request, reply) => {
    guard(request);
    void reply.header("cache-control", "no-store");
    if (!cloudComputers) return unavailable(reply);
    const session = await readSession(request, reply);
    if (!session) return signIn(reply, cloudComputerBillingPortalPath);
    try {
      const { url } = await cloudComputers.billingPortal(accountOf(session));
      return reply.redirect(url, 303);
    } catch (error) {
      if (!(error instanceof ControlPlaneError) || error.code !== "not_found") throw error;
      return renderLanding(reply, cloudComputers, session, {
        refusal: null,
        notice: cloudWords("cloud.web.noBilling"),
      });
    }
  });

  if (cloudComputers?.workspaces) {
    app.post(cloudComputerWorkspacePortalPath, { bodyLimit: 2048 }, async (request, reply) => {
      guard(request);
      void reply.header("cache-control", "no-store");
      requireExactOrigin(request, portalOrigin.origin);
      const session = await readSession(request, reply);
      if (!session) return signIn(reply, cloudComputerPortalPath);
      if (await mustAgree(cloudComputers, accountOf(session)))
        return reply.redirect(cloudComputerAgreePortalPath, 303);
      const { id, power, request: change } = readLinuxForm(parseForm(request.body));
      try {
        // Every change uses the revision the owner saw. Never retry against a
        // newer workspace.
        await cloudComputers.changeWorkspace(id, accountOf(session), change);
      } catch (error) {
        if (!(error instanceof ControlPlaneError)) throw error;
        return renderLanding(reply.code(error.status), cloudComputers, session, {
          refusal: (state) => workspaceRefusal(error, id, state),
          notice: null,
        });
      }
      return reply.redirect(
        power ? cloudComputerWorkspaceAnchor : cloudComputerSettingsAnchor,
        303,
      );
    });
  }

  for (const action of ["suspend", "resume", "delete"] as const) {
    app.post(cloudComputerActionPortalPath(action), async (request, reply) => {
      guard(request);
      void reply.header("cache-control", "no-store");
      requireExactOrigin(request, portalOrigin.origin);
      if (!cloudComputers) return unavailable(reply);
      const session = await readSession(request, reply);
      if (!session) return signIn(reply, cloudComputerPortalPath);
      const form = parseForm(request.body);
      const parsed =
        action === "delete"
          ? DeleteFormSchema.parse(form)
          : { ...ActionFormSchema.parse(form), confirm: undefined };
      const id = CloudComputerIdSchema.safeParse(parsed.id);
      if (!id.success) throw new ControlPlaneError("bad_request", "Cloud Computer is invalid");
      if (
        action === "delete" &&
        parsed.confirm?.trim().toLowerCase() !== cloudWords("cloud.delete.word")
      )
        return renderLanding(reply.code(400), cloudComputers, session, {
          refusal: (state) => ({
            sentence: cloudWords("cloud.web.typeWord"),
            next: cloudWords(
              state.kind === "computer" && state.computer.given
                ? "cloud.delete.given"
                : "cloud.delete.body",
            ),
          }),
          notice: null,
        });
      try {
        await cloudComputers.mutate(id.data, action, accountOf(session));
      } catch (error) {
        const refusal = refused(error);
        if (!refusal) throw error;
        return renderLanding(reply.code(refusal.status), cloudComputers, session, {
          refusal: refusal.refusal,
          notice: null,
        });
      }
      return reply.redirect(cloudComputerPortalPath, 303);
    });
  }

  async function renderLanding(
    reply: FastifyReply,
    store: CloudComputerStore,
    session: PortalSession | undefined,
    input: {
      readonly refusal:
        | CloudComputerRefusal
        | null
        | ((state: CloudComputerLanding) => CloudComputerRefusal | null);
      readonly notice: string | null;
      readonly setupId?: string | null;
      /** Shows the start of one just resumed, not its settings. */
      readonly followStart?: boolean;
    },
  ): Promise<string | FastifyReply> {
    let state: CloudComputerLanding;
    if (!session) {
      // While none is sold, this page is only for whoever has one, so it asks who this is.
      if (store.salesClosed) return signIn(reply, cloudComputerPortalPath);
      state = {
        kind: "signed-out",
        plan: store.offer,
        signInHref: signInHref(cloudComputerPortalPath),
      };
    } else {
      const account = accountOf(session);
      const computers = await store.listForAccount(account);
      const current = currentComputer(computers);
      if (store.salesClosed && computers.length === 0) return unavailable(reply);
      const starting =
        current && input.followStart ? await options.starting?.(reply, session, current) : null;
      if (starting) return starting;
      const setUpNow =
        current && current.id === input.setupId && !current.adoptsDeploymentId ? current : null;
      // Set up before its buyer came back: the same front door opens it at once.
      if (setUpNow?.status === "ready" && !setUpNow.deletion) return reply.redirect("/", 303);
      if (setUpNow?.status === "preparing") {
        // The front door follows a fresh setup through to the workspace. Leave
        // ordinary status checks on the management page.
        void reply.header("refresh", `${cloudComputerPreparingRefreshSeconds}; url=/`);
        return sendBrowserPage(reply, {
          body: cloudComputerSetupBody({
            account: pageAccount(session),
            computer: setUpNow,
            portalHost: portalOrigin.host,
          }),
          fonts,
          title: titles,
        });
      }
      state = current
        ? {
            kind: "computer",
            plan: await store.planFor(account),
            plans: current.given
              ? undefined
              : await store.planChanges.view(
                  account,
                  current.id,
                  current.status === "ready" ? current.workspace?.plan : undefined,
                ),
            computer: current,
            openAction: await open(account, current),
          }
        : {
            kind: "offer",
            plan: await store.offerFor(account),
            deleted: computers[0]?.status === "deleted",
            ...(computers[0]?.given ? { given: true as const } : {}),
            ...(computers[0]?.deletion ? { deletion: computers[0].deletion } : {}),
          };
    }
    // A plain timed reload follows setup without a script.
    if (
      (state.kind === "computer" &&
        ((state.plans?.waiting && !state.plans.payable) ||
          state.computer.status === "preparing" ||
          (state.computer.status === "ready" && state.computer.silent) ||
          state.computer.deletion ||
          (state.computer.status === "ready" &&
            state.computer.personalLinux &&
            personalLinuxStatus(state.computer.workspace).pending))) ||
      (state.kind === "offer" && state.deletion && !state.deletion.storedBackupDataRemovedAt)
    )
      void reply.header("refresh", String(cloudComputerPreparingRefreshSeconds));
    return sendBrowserPage(reply, {
      body: cloudComputerLandingBody({
        account: session ? pageAccount(session) : null,
        state,
        ...(state.kind !== "computer" && state.plan ? { offers: await store.choices() } : {}),
        preview: state.kind === "computer" ? await store.previewOf(state.computer.id) : null,
        ...input,
        refusal: typeof input.refusal === "function" ? input.refusal(state) : input.refusal,
      }),
      fonts,
      title: titles,
    });
  }

  async function renderLine(
    reply: FastifyReply,
    store: CloudComputerStore,
    session: PortalSession,
    deletion?: CloudComputerDeletion,
  ): Promise<string> {
    const line = waitingLine(store);
    return sendBrowserPage(reply, {
      body: cloudComputerLineBody({
        account: pageAccount(session),
        downloadUrl: options.downloadUrl ?? null,
        salesClosed: store.salesClosed,
        ...(deletion ? { deletion } : {}),
        place: line ? await line.place(accountOf(session)) : "closed",
      }),
      fonts,
      title: titles,
    });
  }

  function signInTo(invited: boolean): SignInLinks {
    return {
      ...options.signIn,
      returnPath: `${cloudComputerStartPortalPath}${invited ? `?${invitedQuery}` : ""}`,
      signInPath: options.signInPath,
    };
  }

  async function open(account: ControlPlaneAccountId, computer: CloudComputerView) {
    if (computer.status !== "ready" || computer.silent) return null;
    if (!computer.deploymentId || !options.openHome) return null;
    return options.openHome(account, computer.deploymentId);
  }

  function pageAccount(session: PortalSession): CloudComputerPageAccount {
    return {
      accountHref: options.accountPath,
      email: session.email,
      signOutAction: options.signOutPath,
    };
  }

  async function renderCheckout(
    reply: FastifyReply,
    session: PortalSession,
    store: CloudComputerStore,
    current: ReturnType<typeof currentComputer>,
    refusal: CloudComputerRefusal | null,
  ) {
    const { personalLinux: _mode, ...price } = await store.planFor(accountOf(session));
    const plan = current
      ? { ...price, ...(current.personalLinux ? { personalLinux: true as const } : {}) }
      : await store.offerFor(accountOf(session));
    if (!plan) return reply.redirect(cloudComputerPortalPath, 303);
    const nonce = plan.personalLinux && !current ? randomUUID() : undefined;
    return sendBrowserPage(reply, {
      ...(nonce ? { policy: browserPagePolicyWithScript(nonce) } : {}),
      body: cloudComputerCheckoutBody({
        account: pageAccount(session),
        plan,
        offers: await store.choices(accountOf(session)),
        ...(current ? { renew: current.id } : {}),
        ...(current?.left ? { returns: true } : {}),
        ...(nonce ? { nonce } : {}),
        requestId: randomUUID(),
        refusal,
      }),
      fonts,
      title: titles,
    });
  }

  function unavailable(reply: FastifyReply): string {
    return sendBrowserPage(reply.code(404), {
      body: cloudComputerUnavailableBody(),
      fonts,
      title: titles,
    });
  }

  function signInHref(returnPath: string): string {
    return `${options.signInPath}?${new URLSearchParams({ return: returnPath })}`;
  }

  function signIn(reply: FastifyReply, returnPath: string): FastifyReply {
    return reply.redirect(signInHref(returnPath), 303);
  }
}

/** Whether the text of now comes before this person's computer; see `agreementFor`. */
export async function mustAgree(
  store: Pick<CloudComputerStore, "beforeStart" | "preview">,
  accountId: ControlPlaneAccountId,
): Promise<boolean> {
  const { preview } = store;
  const standing = await store.beforeStart(accountId);
  return (
    standing !== null &&
    standing.agreedTo !== agreementFor(preview?.includedAi, standing.ownBrowser).version
  );
}

/** The person's one Cloud Computer: the newest that isn't deleted. */
function currentComputer(
  computers: readonly CloudComputerView[],
): Exclude<CloudComputerView, { status: "deleted" }> | null {
  return (
    computers.find(
      (computer): computer is Exclude<CloudComputerView, { status: "deleted" }> =>
        computer.status !== "deleted",
    ) ?? null
  );
}

function workspaceRefusal(
  error: ControlPlaneError,
  id: string,
  state: CloudComputerLanding,
): CloudComputerRefusal | null {
  const next = "Check the latest status before trying again.";
  if (error.code !== "conflict")
    return { sentence: "We couldn’t confirm the change to Linux.", next };
  const { message } = error;
  // The refreshed page already shows this sentence beside the computer's status.
  if (
    state.kind === "computer" &&
    state.computer.id === id &&
    state.computer.status === "ready" &&
    state.computer.workspace?.trafficNotice === message
  )
    return null;
  // Providers also use conflict for internal details. Only these public limits can be quoted.
  const known =
    /^Extra computers can cost up to \$[0-9]{1,4} a day here\. Choose that or less\.$/u.test(
      message,
    ) ||
    /^This computer can have up to [0-9]{1,3} GB of memory here\.$/u.test(message) ||
    message === "This computer is on a monthly plan, so there is no daily dollar limit." ||
    message === "This computer's size comes from its plan." ||
    message ===
      "This computer can't be kept running here. It sleeps when nothing is at work and wakes by itself when you need it." ||
    message === "We can't measure anybody's traffic right now. Until we can, nothing new starts.";
  return { sentence: known ? message : "Linux changed or isn’t ready for that request.", next };
}

/** A refusal the store wrote for people, with what to do next; anything else is thrown on. */
function refused(
  error: unknown,
): { readonly status: number; readonly refusal: CloudComputerRefusal } | null {
  if (!(error instanceof ControlPlaneError)) return null;
  if (!["conflict", "unavailable", "forbidden", "bad_request"].includes(error.code)) return null;
  return {
    status: error.status,
    refusal: cloudComputerRefusal(error.code, error.message, error.reason),
  };
}

function accountOf(session: PortalSession): ControlPlaneAccountId {
  return ControlPlaneAccountIdSchema.parse(session.accountId);
}
