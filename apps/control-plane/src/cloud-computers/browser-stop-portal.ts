import { createHmac, timingSafeEqual } from "node:crypto";
import {
  ControlPlaneAccountIdSchema,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import {
  escapeHtml,
  frame,
  icon,
  identity,
  statusPageBody,
  type BrowserPageFonts,
} from "@opensteer/shared/browserPage";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isRecentAccountAuthentication, type ControlPlaneAuth } from "../auth/auth.js";
import { parseForm, readCookie } from "../portal/browser-http.js";
import { sendBrowserPage, type SignedInAccount } from "../portal/pages.js";
import type { BrowserStopSession, PortalSessionStore } from "../portal/portal-sessions.js";
import { ControlPlaneError } from "../server/errors.js";
import { logAccountEvent } from "../server/events.js";
import type { BrowserStopEntry } from "./browser-only.js";
import type { CloudComputerStore } from "./store.js";

export const browserStopPortalPath = "/stop";
const browserStopMaxPerHour = 3;
const refusedLogWindowMs = 10 * 60_000;
const sinceDay = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

/**
 * The owner's `/stop` page: lists who has a cloud browser and switches one person off.
 * Requires an explicitly enabled operator identity in configuration or the Account database.
 * Every unauthorized request falls through `reply.callNotFound()` with zero headers or cookies set.
 */
export function registerBrowserStopPortal(
  app: FastifyInstance,
  options: {
    readonly auth: ControlPlaneAuth;
    readonly cloudComputers: CloudComputerStore | undefined;
    readonly fonts: BrowserPageFonts | undefined;
    readonly ownsRequest: (request: FastifyRequest) => boolean;
    readonly portalOrigin: URL;
    readonly portalSessions: PortalSessionStore;
    readonly sessionCookieName: string;
    readonly signInPath: string;
    readonly signOutPath: string;
  },
): void {
  const { auth, fonts, ownsRequest, portalOrigin, portalSessions } = options;
  const store = options.cloudComputers;
  const allowed = store?.browserStopBy ?? [];
  if (!store) return;

  const now = () => store.now();
  const refusedState = new Map<
    ControlPlaneAccountId,
    { lastLoggedAt: number; suppressed: number }
  >();

  async function authorize(request: FastifyRequest): Promise<BrowserStopSession | undefined> {
    if (!ownsRequest(request)) return undefined;
    const token = readCookie(request, options.sessionCookieName);
    if (!token) return undefined;
    return portalSessions.readBrowserStopActor(token, allowed, now());
  }

  function logRefused(
    request: FastifyRequest,
    actor: BrowserStopSession,
    code: string,
    targetAccountId?: ControlPlaneAccountId,
  ): void {
    const at = now().getTime();
    const previous = refusedState.get(actor.accountId);
    if (
      !previous ||
      at < previous.lastLoggedAt ||
      at - previous.lastLoggedAt >= refusedLogWindowMs
    ) {
      const count = (previous && at >= previous.lastLoggedAt ? previous.suppressed : 0) + 1;
      refusedState.set(actor.accountId, { lastLoggedAt: at, suppressed: 0 });
      logAccountEvent(
        request.log,
        "account.browser_stop.refused",
        {
          actorAccountId: actor.accountId,
          ...(targetAccountId ? { accountId: targetAccountId } : {}),
          code,
          count,
        },
        "Cloud browser stop refused",
      );
      return;
    }
    previous.suppressed += 1;
  }

  function logApplied(
    request: FastifyRequest,
    actor: BrowserStopSession,
    targetAccountId: ControlPlaneAccountId,
  ): void {
    logAccountEvent(
      request.log,
      "account.browser_stop.applied",
      { actorAccountId: actor.accountId, accountId: targetAccountId },
      "Cloud browser stopped",
    );
  }

  async function confirmationToken(
    actor: BrowserStopSession,
    targetAccountId: ControlPlaneAccountId,
  ): Promise<string> {
    const { secret } = await auth.$context;
    return createHmac("sha256", secret)
      .update(
        `opensteer-browser-stop\0${actor.accountId}\0${actor.portalSessionId}\0${actor.accountSessionId}\0${targetAccountId}`,
      )
      .digest("base64url");
  }

  const reauthenticate = (
    reply: FastifyReply,
    actor: BrowserStopSession,
    returnPath: string,
  ): FastifyReply =>
    reply.redirect(
      `${options.signInPath}?${new URLSearchParams({
        reauthenticate: "1",
        provider: actor.provider,
        return: returnPath,
      })}`,
      303,
    );

  const actorFoot = (actor: BrowserStopSession): SignedInAccount => ({
    email: actor.email,
    signOutAction: options.signOutPath,
  });

  app.get(browserStopPortalPath, async (request, reply) => {
    const actor = await authorize(request);
    if (!actor) return reply.callNotFound();
    void reply.header("cache-control", "no-store");
    if (!isRecentAccountAuthentication(actor.accountSessionCreatedAt, now().getTime())) {
      return reauthenticate(reply, actor, browserStopPortalPath);
    }
    const people = await store.browserOnly.stopList();
    return sendBrowserPage(reply, {
      body: stopListBody({ account: actorFoot(actor), people }),
      fonts,
      title: "Stop a cloud browser · Opensteer",
    });
  });

  app.get(`${browserStopPortalPath}/:accountId`, async (request, reply) => {
    const actor = await authorize(request);
    if (!actor) return reply.callNotFound();
    void reply.header("cache-control", "no-store");
    const parsedId = ControlPlaneAccountIdSchema.safeParse(
      (request.params as { readonly accountId?: string }).accountId,
    );
    const returnPath = parsedId.success
      ? `${browserStopPortalPath}/${parsedId.data}`
      : browserStopPortalPath;
    if (!isRecentAccountAuthentication(actor.accountSessionCreatedAt, now().getTime())) {
      return reauthenticate(reply, actor, returnPath);
    }
    if (!parsedId.success) {
      return sendBrowserPage(reply.code(404), {
        body: stopMissingBody(),
        fonts,
        title: "Not in the list · Opensteer",
      });
    }
    const target = await store.browserOnly.stopTarget(parsedId.data);
    if (!target) {
      return sendBrowserPage(reply.code(404), {
        body: stopMissingBody(),
        fonts,
        title: "Not in the list · Opensteer",
      });
    }
    if (target.hasComputer)
      return sendBrowserPage(reply.code(409), {
        body: stopRefusedBody("Nothing was stopped.", computerNotice),
        fonts,
        title: "Nothing was stopped · Opensteer",
      });
    if (target.stopped) {
      return sendBrowserPage(reply, {
        body: stopResultBody({
          account: actorFoot(actor),
          alreadyStopped: true,
          deleting: false,
          stillRunning: target.stillRunning,
          targetAccountId: target.accountId,
        }),
        fonts,
        title: "Already stopped · Opensteer",
      });
    }
    const confirm = await confirmationToken(actor, target.accountId);
    return sendBrowserPage(reply, {
      body: stopConfirmBody({ account: actorFoot(actor), confirm, target }),
      fonts,
      title: `Stop ${target.address} · Opensteer`,
    });
  });

  app.post(browserStopPortalPath, async (request, reply) => {
    const actor = await authorize(request);
    if (!actor) return reply.callNotFound();
    void reply.header("cache-control", "no-store");
    if (request.headers.origin !== portalOrigin.origin) {
      logRefused(request, actor, "origin");
      throw new ControlPlaneError("forbidden", "Request origin is not allowed");
    }
    const form = parseForm(request.body);
    const parsedTarget = ControlPlaneAccountIdSchema.safeParse(form.accountId ?? "");
    const returnPath = parsedTarget.success
      ? `${browserStopPortalPath}/${parsedTarget.data}`
      : browserStopPortalPath;
    if (!isRecentAccountAuthentication(actor.accountSessionCreatedAt, now().getTime())) {
      logRefused(
        request,
        actor,
        "reauthenticate",
        parsedTarget.success ? parsedTarget.data : undefined,
      );
      return reauthenticate(reply, actor, returnPath);
    }
    if (!parsedTarget.success) {
      logRefused(request, actor, "bad_request");
      return sendBrowserPage(reply.code(400), {
        body: stopRefusedBody("Nothing was stopped.", "Pick a person from the list and try again."),
        fonts,
        title: "Nothing was stopped · Opensteer",
      });
    }
    const targetId = parsedTarget.data;
    const expectedConfirm = await confirmationToken(actor, targetId);
    if (!matchesToken(expectedConfirm, form.confirm ?? "")) {
      logRefused(request, actor, "confirmation", targetId);
      const target = await store.browserOnly.stopTarget(targetId);
      if (target && !target.hasComputer && !target.stopped) {
        return sendBrowserPage(reply.code(409), {
          body: stopConfirmBody({
            account: actorFoot(actor),
            alert:
              "Nothing was stopped. That page expired or came from another sign-in. Check the person below and try again.",
            confirm: expectedConfirm,
            target,
          }),
          fonts,
          title: `Stop ${target.address} · Opensteer`,
        });
      }
      return sendBrowserPage(reply.code(409), {
        body: stopRefusedBody(
          "Nothing was stopped.",
          "That page expired or came from another sign-in.",
        ),
        fonts,
        title: "Nothing was stopped · Opensteer",
      });
    }

    const result = await store.browserOnly.stopByAccountId(targetId, form.address ?? "", {
      maxPerHour: browserStopMaxPerHour,
    });
    switch (result.status) {
      case "stopped":
        logApplied(request, actor, targetId);
        return sendBrowserPage(reply, {
          body: stopResultBody({
            account: actorFoot(actor),
            alreadyStopped: false,
            deleting: result.deleting,
            stillRunning: result.stillRunning,
            targetAccountId: targetId,
          }),
          fonts,
          title: "Browser stopped · Opensteer",
        });
      case "already_stopped":
        return sendBrowserPage(reply, {
          body: stopResultBody({
            account: actorFoot(actor),
            alreadyStopped: true,
            deleting: result.deleting,
            stillRunning: result.stillRunning,
            targetAccountId: targetId,
          }),
          fonts,
          title: "Already stopped · Opensteer",
        });
      case "address_mismatch": {
        logRefused(request, actor, "address_mismatch", targetId);
        const target = await store.browserOnly.stopTarget(targetId);
        if (target && !target.hasComputer && !target.stopped) {
          return sendBrowserPage(reply.code(400), {
            body: stopConfirmBody({
              account: actorFoot(actor),
              alert:
                "Nothing was stopped. The address didn’t match this account’s current address.",
              confirm: expectedConfirm,
              target,
            }),
            fonts,
            title: `Stop ${target.address} · Opensteer`,
          });
        }
        return sendBrowserPage(reply.code(400), {
          body: stopRefusedBody(
            "Nothing was stopped.",
            "The address didn’t match this account’s current address.",
          ),
          fonts,
          title: "Nothing was stopped · Opensteer",
        });
      }
      case "busy": {
        logRefused(request, actor, "busy", targetId);
        const target = await store.browserOnly.stopTarget(targetId);
        if (target && !target.hasComputer && !target.stopped) {
          return sendBrowserPage(reply.code(503), {
            body: stopConfirmBody({
              account: actorFoot(actor),
              alert: "Not stopped yet. The service was busy — press Stop again.",
              confirm: expectedConfirm,
              target,
            }),
            fonts,
            title: `Stop ${target.address} · Opensteer`,
          });
        }
        return sendBrowserPage(reply.code(503), {
          body: stopRefusedBody(
            "Not stopped yet.",
            "The service was busy — press again from the list.",
          ),
          fonts,
          title: "Not stopped yet · Opensteer",
        });
      }
      case "rate_limited":
        logRefused(request, actor, "rate_limited", targetId);
        return sendBrowserPage(reply.code(429), {
          body: stopRefusedBody(
            "Limit reached.",
            "At most three different people can be stopped here in an hour. Use the operator command or the emergency brake for more.",
          ),
          fonts,
          title: "Limit reached · Opensteer",
        });
      case "cloud_computer":
        logRefused(request, actor, "cloud_computer", targetId);
        return sendBrowserPage(reply.code(409), {
          body: stopRefusedBody("Nothing was stopped.", computerNotice),
          fonts,
          title: "Nothing was stopped · Opensteer",
        });
      case "never_in":
      case "not_found":
        logRefused(request, actor, result.status, targetId);
        return sendBrowserPage(reply.code(404), {
          body: stopMissingBody(),
          fonts,
          title: "Not in the list · Opensteer",
        });
    }
  });
}

function matchesToken(expected: string, received: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(received, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function shortAccountId(accountId: ControlPlaneAccountId): string {
  return accountId.slice(0, 13);
}

function formatSince(date: Date): string {
  return sinceDay.format(date);
}

function statusMeta(entry: BrowserStopEntry): {
  readonly label: string;
  readonly tone: "ok" | "warn" | "muted";
} {
  if (entry.stillRunning) {
    return { label: "Stopped · Their browser is still running", tone: "warn" };
  }
  if (entry.stopped) return { label: "Stopped", tone: "muted" };
  return { label: "In", tone: "ok" };
}

function stopListBody(input: {
  readonly account: SignedInAccount;
  readonly people: readonly BrowserStopEntry[];
}): string {
  const rows = input.people
    .map((person) => {
      const status = statusMeta(person);
      const href = `${browserStopPortalPath}/${encodeURIComponent(person.accountId)}`;
      return `<li class="row"><span class="row__text"><span class="row__title"><a class="row__name" href="${escapeHtml(href)}">${escapeHtml(person.address)}</a><span class="row__status"><span class="dot dot--${status.tone}" aria-hidden="true"></span>${escapeHtml(status.label)}</span></span><span class="row__detail">In since ${escapeHtml(formatSince(person.since))} · <span class="mono">${escapeHtml(shortAccountId(person.accountId))}</span></span></span><span class="row__go" aria-hidden="true">${icon("chevron")}</span></li>`;
    })
    .join("");
  const content = rows
    ? `<ul class="panel">${rows}</ul>`
    : `<p class="lead">No one has a cloud browser right now.</p>`;
  return frame({
    title: "Cloud browsers",
    description: "Pick one person to switch their cloud browser off. Nothing is deleted.",
    content,
    foot: {
      start: identity({ email: input.account.email, switchAction: input.account.signOutAction }),
    },
  });
}

function stopConfirmBody(input: {
  readonly account: SignedInAccount;
  readonly alert?: string;
  readonly confirm: string;
  readonly target: BrowserStopEntry;
}): string {
  const alert = input.alert
    ? `<div class="alert" role="alert"><p class="alert__title">${escapeHtml(input.alert)}</p></div>`
    : "";
  return frame({
    title: `Stop ${input.target.address}?`,
    description: "Their windows close at once. Nothing is deleted. You can’t undo it here.",
    content: `${alert}<div class="panel"><div class="row"><span class="row__text"><span class="row__title">${escapeHtml(input.target.address)}</span><span class="row__detail">In since ${escapeHtml(formatSince(input.target.since))} · <span class="mono">${escapeHtml(shortAccountId(input.target.accountId))}</span></span></span></div></div><form id="browser-stop" class="form" method="post" action="${browserStopPortalPath}"><input type="hidden" name="accountId" value="${escapeHtml(input.target.accountId)}"><input type="hidden" name="confirm" value="${escapeHtml(input.confirm)}"><label class="lead" for="stop-address">Type <strong>${escapeHtml(input.target.address)}</strong> to confirm</label><span class="field"><input id="stop-address" name="address" type="text" inputmode="email" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" required></span><div class="moves"><a class="btn btn--ghost btn--large" href="${browserStopPortalPath}">Back</a><button class="btn btn--destructive btn--large" type="submit">Stop</button></div></form>`,
    foot: {
      start: identity({ email: input.account.email, switchAction: input.account.signOutAction }),
    },
  });
}

function stopResultBody(input: {
  readonly account: SignedInAccount;
  readonly alreadyStopped: boolean;
  readonly deleting: boolean;
  readonly stillRunning: boolean;
  readonly targetAccountId: ControlPlaneAccountId;
}): string {
  const browserLine = input.deleting
    ? "Their browser is being deleted and can’t reopen."
    : input.stillRunning
      ? "Their browser: still running, we keep asking."
      : "Their browser: has ended.";
  const refresh =
    input.stillRunning && !input.deleting
      ? `<a class="btn btn--large" href="${escapeHtml(`${browserStopPortalPath}/${input.targetAccountId}`)}">Check again</a>`
      : "";
  return frame({
    title: input.alreadyStopped ? "Already stopped" : "Stopped",
    description: input.deleting
      ? "Deletion is in progress."
      : input.stillRunning
        ? "Their windows may still be open."
        : "Their windows are closed. Nothing was deleted.",
    content: `<p class="lead">${escapeHtml(browserLine)}</p><div class="moves"><a class="btn btn--primary btn--large" href="${browserStopPortalPath}">Back to list</a>${refresh}</div>`,
    foot: {
      start: identity({ email: input.account.email, switchAction: input.account.signOutAction }),
    },
  });
}

const computerNotice = "This account has a Cloud Computer. You can’t stop it or its browser here.";

function stopMissingBody(): string {
  return stopRefusedBody("Not in the list", "This account doesn’t have a browser of its own.");
}

function stopRefusedBody(title: string, detail: string): string {
  return statusPageBody({
    action: { href: browserStopPortalPath, label: "Back to list" },
    detail,
    mark: "alert",
    title,
    tone: "warn",
  });
}
