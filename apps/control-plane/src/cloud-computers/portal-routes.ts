import { randomUUID } from "node:crypto";
import {
  CloudComputerIdSchema,
  CloudComputerTimeZoneSchema,
  ControlPlaneAccountIdSchema,
  cloudWords,
  personalLinuxStatus,
  type CloudComputerView,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import type { BrowserPageFonts } from "@opensteer/shared/browserPage";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { parseForm, requireExactOrigin } from "../portal/browser-http.js";
import { browserPagePolicyWithScript, sendBrowserPage } from "../portal/pages.js";
import type { PortalSession } from "../portal/portal-sessions.js";
import { ControlPlaneError } from "../server/errors.js";
import {
  cloudComputerActionPortalPath,
  cloudComputerBillingPortalPath,
  cloudComputerCheckoutBody,
  cloudComputerCheckoutPortalPath,
  cloudComputerLandingBody,
  cloudComputerPortalPath,
  cloudComputerPaymentBody,
  cloudComputerRefusal,
  cloudComputerSetupBody,
  cloudComputerUnavailableBody,
  cloudComputerWorkspaceAnchor,
  cloudComputerWorkspacePortalPath,
  type CloudComputerLanding,
  type CloudComputerPageAccount,
  type CloudComputerRefusal,
} from "./portal-pages.js";
import type { CloudComputerStore } from "./store.js";

/** How often a page still being set up asks the browser to load it again, in seconds. */
export const cloudComputerPreparingRefreshSeconds = 5;
const titles = cloudWords("cloud.web.title");
const CheckoutFormSchema = z.strictObject({
  requestId: z.uuid(),
  copyAhead: z.literal("1").optional(),
  personalLinux: z.literal("1").optional(),
  // An older browser can know a zone this server doesn't. It can still check out.
  timeZone: CloudComputerTimeZoneSchema.optional().catch(undefined),
  renew: CloudComputerIdSchema.optional(),
});
const ActionFormSchema = z.strictObject({ id: z.string().max(64) });
const WorkspacePowerFormSchema = z.strictObject({
  id: CloudComputerIdSchema,
  revision: z
    .string()
    .regex(/^(?:0|[1-9][0-9]{0,15})$/u)
    .transform(Number)
    .pipe(z.int().nonnegative()),
  action: z.enum(["start", "stop"]),
});
const DeleteFormSchema = z.strictObject({ id: z.string().max(64), confirm: z.string().max(64) });
const CheckoutQuerySchema = z.object({ checkout: z.uuid().optional() }).loose();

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
    readonly signInPath: string;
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
    return renderLanding(reply, cloudComputers, session, {
      refusal: null,
      setupId: purchase?.status === "completed" ? purchase.setupId : null,
      notice: purchase?.status === "completed" ? cloudWords("cloud.web.checkout.paid") : null,
    });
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
      const { id, revision, action } = WorkspacePowerFormSchema.parse(parseForm(request.body));
      try {
        // Both manual stop and keeping a sleeping machine stopped use the
        // revision the owner saw. Never retry against a newer workspace.
        await cloudComputers.changeWorkspace(id, accountOf(session), {
          revision,
          change: { kind: action },
        });
      } catch (error) {
        if (!(error instanceof ControlPlaneError)) throw error;
        return renderLanding(reply.code(error.status), cloudComputers, session, {
          refusal: {
            sentence:
              error.code === "conflict"
                ? "Linux changed or isn’t ready for that request."
                : "We couldn’t confirm the change to Linux.",
            next: "Check the latest status before trying again.",
          },
          notice: null,
        });
      }
      return reply.redirect(cloudComputerWorkspaceAnchor, 303);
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
          refusal: {
            sentence: cloudWords("cloud.web.typeWord"),
            next: cloudWords("cloud.delete.body"),
          },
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
      readonly refusal: CloudComputerRefusal | null;
      readonly notice: string | null;
      readonly setupId?: string | null;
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
            plan: store.plan,
            computer: current,
            openAction: await open(account, current),
          }
        : {
            kind: "offer",
            plan: await store.offerFor(account),
            deleted: computers[0]?.status === "deleted",
            ...(computers[0]?.deletion ? { deletion: computers[0].deletion } : {}),
          };
    }
    // A plain timed reload follows setup without a script.
    if (
      (state.kind === "computer" &&
        (state.computer.status === "preparing" ||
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
        ...input,
      }),
      fonts,
      title: titles,
    });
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
    const { personalLinux: _mode, ...price } = store.plan;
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
