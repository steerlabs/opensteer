import type { CompanyAnswer, CompanyJoining } from "@opensteer/protocol";
import type { HostClient } from "../host/client.js";
import { homeFailureText } from "../host/failure-text.js";
import { mutationIdempotencyKey, unwrapRpcResult } from "../host/host-session-client.js";
import { companyNeedsJoin } from "./company-view.js";
import { companyServerHost, companyWords } from "./company-words.js";

type CompanyHost = Pick<HostClient, "rpc">;

/** The company and the person's join now, with the times the snapshot has only as of the last change. */
export async function readCompany(
  { rpc }: CompanyHost,
  signal?: AbortSignal,
): Promise<CompanyAnswer> {
  return unwrapRpcResult(await rpc["company.get"]({}, signal ? { signal } : undefined));
}

async function command(
  { rpc }: CompanyHost,
  input:
    | { readonly type: "company.join"; readonly server: string }
    | { readonly type: "company.cancel" | "company.check" | "company.leave" },
) {
  return unwrapRpcResult(
    await rpc["commands.dispatch"]({
      ...input,
      idempotencyKey: mutationIdempotencyKey("company"),
    }),
  );
}

/** Asks the company's server now. */
export const checkCompany = (host: CompanyHost) => command(host, { type: "company.check" });
/** Leaves the company, or puts away the notice that it ended. Only ever from the person's press. */
export const leaveCompany = (host: CompanyHost) => command(host, { type: "company.leave" });
/** Ends the attempt to join, or puts away the one that failed. It never leaves a company. */
const cancelJoin = (host: CompanyHost) => command(host, { type: "company.cancel" });
/** Puts a failed attempt away, and lets go on what somebody has begun elsewhere since. */
async function putAwayFailed(host: CompanyHost): Promise<void> {
  const { joining } = await readCompany(host);
  if (joining?.state === "failed") await cancelJoin(host);
}

/** The browser a join goes on in, taken during the click so the browser lets it open. */
export interface CompanyBrowser {
  launch(url: string): Promise<void> | void;
  /** Nothing opened after all. */
  close?(): void;
}
/** The browser refused to open a page, in words for the person. */
export class CompanyBrowserBlocked extends Error {}

type CompanyJoinStep =
  | { readonly kind: "asking"; readonly error: string | null }
  | { readonly kind: "starting" | "joined" }
  /** The company's page is open; the Home says when it ended. */
  | {
      readonly kind: "browser";
      readonly server: string;
      /** Null for a join begun before this screen: its address was given only once. */
      readonly launchUrl: string | null;
      /** What to do there, or what the Home waits for besides the person. */
      readonly detail: string;
    };

const asking: CompanyJoinStep = { kind: "asking", error: null };
const pollMs = 1_000;

/**
 * One person joining, from the button to its end. The Home runs the join and says how it stands;
 * this opens the browser and asks. Leaving the screen only stops asking: the person may still
 * confirm in their browser.
 */
export class CompanyJoin {
  readonly #host: CompanyHost;
  readonly #open: () => CompanyBrowser;
  readonly #listeners = new Set<() => void>();
  #step: CompanyJoinStep = asking;
  /** Counts the steps, so that an answer to an earlier one changes nothing. */
  #turn = 0;
  /** Told to the Home, which must hear it before the next join. */
  #puttingAway: Promise<unknown> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(host: CompanyHost, open: () => CompanyBrowser) {
    this.#host = host;
    this.#open = open;
  }

  readonly getSnapshot = (): CompanyJoinStep => this.#step;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Goes on with a join begun before this screen was up, such as before a reload. */
  async resume(): Promise<void> {
    if (this.#step !== asking) return;
    const turn = this.#turn;
    const joining = (await readCompany(this.#host).catch(() => null))?.joining;
    if (turn === this.#turn && joining) this.#standing(joining, null);
  }

  /** Only ever from the person's press: a link fills in an address and stops there. */
  async start(server: string): Promise<void> {
    if (this.#step.kind === "starting") return;
    const turn = this.#go({ kind: "starting" });
    let browser: CompanyBrowser | undefined;
    let begun = false;
    try {
      browser = this.#open();
      await this.#puttingAway;
      const started = await command(this.#host, { type: "company.join", server });
      if (started.type !== "company.join") throw new Error("Join answered as another command.");
      begun = true;
      if (turn === this.#turn) {
        await browser.launch(started.launchUrl);
        if (turn === this.#turn)
          this.#standing({ server, state: "waiting", problem: null }, started.launchUrl);
        return;
      }
    } catch (error) {
      if (turn === this.#turn)
        this.#go({
          kind: "asking",
          error:
            error instanceof CompanyBrowserBlocked
              ? error.message
              : homeFailureText(error, companyWords.notFinished),
        });
    }
    browser?.close?.();
    // Nobody can finish it: no browser shows its page.
    if (begun) this.#puttingAway = cancelJoin(this.#host).catch(() => undefined);
  }

  /**
   * The person stopped waiting: a page still open in their browser joins nothing any more. One that
   * ended well a moment before is a company, and stays, and this says so.
   */
  readonly cancel = (): void => {
    this.#puttingAway = this.#cancel(this.#go(asking));
  };

  async #cancel(turn: number): Promise<void> {
    let next: CompanyJoinStep = asking;
    try {
      await cancelJoin(this.#host);
      const { company } = await readCompany(this.#host);
      if (company && !companyNeedsJoin(company)) next = { kind: "joined" };
    } catch (error) {
      next = { kind: "asking", error: homeFailureText(error, companyWords.notCancelled) };
    }
    if (turn === this.#turn && next !== asking) this.#go(next);
  }

  async #ask(launchUrl: string | null): Promise<void> {
    const turn = this.#turn;
    const answer = await readCompany(this.#host).catch(() => null);
    if (turn !== this.#turn) return;
    if (!answer) this.#askLater(launchUrl);
    else if (answer.joining) this.#standing(answer.joining, launchUrl);
    else if (answer.company && !companyNeedsJoin(answer.company)) this.#go({ kind: "joined" });
    // Put away on another device, or the Home started again.
    else this.#go({ kind: "asking", error: companyWords.notFinished });
  }

  /** What the Home says of the attempt: under way, or failed for its reason. */
  #standing({ problem, server, state }: CompanyJoining, launchUrl: string | null): void {
    if (state === "failed") {
      this.#go({ kind: "asking", error: problem ?? companyWords.notFinished });
      return;
    }
    const where = companyServerHost(server);
    this.#go({
      kind: "browser",
      server,
      launchUrl,
      detail:
        problem ?? `Sign in at ${where} and confirm there. Nothing changes here until you do.`,
    });
    this.#askLater(launchUrl);
  }

  #askLater(launchUrl: string | null): void {
    this.#timer = setTimeout(() => void this.#ask(launchUrl), pollMs);
  }

  #go(step: CompanyJoinStep): number {
    this.#stop();
    this.#step = step;
    for (const listener of this.#listeners) listener();
    return this.#turn;
  }

  #stop(): void {
    this.#turn += 1;
    clearTimeout(this.#timer);
  }

  /** The screen is gone. Why a join failed was read on it, so the Home needn't bring it up again. */
  dispose(): void {
    this.#stop();
    if (this.#step.kind !== "asking" || this.#step.error === null) return;
    this.#step = asking;
    this.#puttingAway = putAwayFailed(this.#host).catch(() => undefined);
  }
}
