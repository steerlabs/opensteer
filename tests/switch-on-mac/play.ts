/**
 * TRIAL ONLY, never merged. One made-up person has Opensteer on computer A and adds computer B; both
 * are copies of the app on one Mac that is thrown away afterwards. While an agent works on A,
 * Opensteer switches to B, and then back. The questions:
 *
 *   1. Do tasks run again on the computer that was left, without starting its app again?
 *   2. Does a task written during the switch, in the window of the computer that is left, arrive and run?
 *   3. Does the agent that was at work go on at the other computer?
 *
 * Real: the app, its Home and Runner, the account service, PostgreSQL, the engine. Stand-ins: the
 * tunnel provider (`tunnel/`), the AI (`model.mjs`), and the person's browser (`signInAtAccount`).
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  _electron as electron,
  chromium,
  type Browser,
  type ElectronApplication,
  type Page,
} from "playwright-core";
import { loadControlPlaneConfig } from "../../apps/control-plane/src/config.js";
import { startControlPlane } from "../../apps/control-plane/src/server/runtime.js";
import { harnessDriverLabel } from "../../packages/core/src/harness-catalog.js";
import {
  accountServiceEnvironment,
  journeyAccount,
  startJourneyPostgres,
} from "../first-run/account-service.js";
import { journeyAppEnvironment } from "../first-run/app-environment.js";
import { signInAtAccount } from "../first-run/browser.js";
import { emitOpenUrl, quitApp } from "../first-run/remote.js";
import { openedByPress, type ElectronAppCalls } from "../first-run/system-browser.js";

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required: play-switch.yml sets it.`);
  return value;
};
const root = required("SWITCH_ROOT");
const out = required("SWITCH_OUT");
const domain = required("SWITCH_DOMAIN");
const address = required("SWITCH_ADDRESS");
const resources = required("OPENSTEER_PERSONAL_E2E_RESOURCES");
const authority = required("NODE_EXTRA_CA_CERTS");
const runtime = path.join(resources, "personal-runtime");
const desktop = path.resolve(import.meta.dirname, "../../apps/desktop");
const accountOrigin = `https://account.${domain}`;
const modelKey = randomBytes(24).toString("base64url");
const edgeToken = randomBytes(24).toString("base64url");
mkdirSync(out, { recursive: true });

/** Nothing that could be a key or a sign-in goes into a log, made up or not. */
function masked(text: string): string {
  return text
    .replaceAll(modelKey, "[masked]")
    .replaceAll(edgeToken, "[masked]")
    .replace(
      /\b(code|state|nonce|token|secret|password|code_challenge|session)=[^&\s"']+/giu,
      "$1=[masked]",
    )
    .replace(/[A-Za-z0-9_+=-]{32,}/gu, (value) =>
      /^[a-z]+_[0-9a-f]{8}-|^[0-9a-f]{8}-|^connect-/u.test(value)
        ? `${value.slice(0, 16)}…`
        : "[masked]",
    );
}
const clock = () => new Date().toISOString().slice(11, 21);
function say(...words: unknown[]): void {
  const line = masked(`${clock()} ${words.map(String).join(" ")}`);
  console.log(line);
  appendFileSync(path.join(out, "play.log"), `${line}\n`);
}
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until<T>(
  what: string,
  ms: number,
  look: () => Promise<T | null | undefined | false>,
): Promise<T> {
  let last: unknown;
  for (const end = Date.now() + ms; Date.now() < end; await pause(500)) {
    const found = await look().catch((error: unknown) => {
      last = error;
      return null;
    });
    if (found) return found;
  }
  throw new Error(
    `${what}: not within ${ms / 1000} s${last ? ` (${String(last).slice(0, 300)})` : ""}`,
  );
}

const children: ChildProcess[] = [];
function background(
  name: string,
  file: string,
  args: readonly string[],
  env: Record<string, string>,
): void {
  const log = openSync(path.join(root, `${name}.log`), "a");
  children.push(
    spawn(file, [...args], { env: { ...process.env, ...env }, stdio: ["ignore", log, log] }),
  );
}

interface Standing {
  readonly here: string;
  readonly move?: { readonly problem: string | null; readonly step: string } | null;
}
interface Snapshot {
  readonly selectedDeploymentId: string | null;
  readonly mainComputer?: Standing;
}
interface Environment {
  readonly connected: boolean;
  readonly id: string;
  readonly name: string;
}
interface Item {
  readonly kind: string;
  readonly messageKind?: string;
  readonly text?: string;
}

/** One computer of the person: a copy of the app with a home folder and data of its own. */
class Computer {
  app!: ElectronApplication;
  environmentId = "";
  harnessId = "";
  readonly name: string;
  readonly folder: string;
  readonly log: string[] = [];
  /** Whose code and Home this copy runs: the last Beta or the one to be looked at. */
  version: "old" | "new" = "new";
  who: { readonly email: string; readonly password: string } = journeyAccount;
  constructor(readonly letter: "A" | "B" | "C") {
    this.name = `Computer ${letter}`;
    this.folder = path.join(root, letter);
  }

  async start(): Promise<void> {
    const user = execFileSync("/usr/bin/id", ["-un"], { encoding: "utf8" }).trim();
    this.app = await electron.launch({
      args: [path.join(desktop, "dist", "switch-start.mjs")],
      cwd: desktop,
      env: {
        HOME: path.join(this.folder, "home"),
        LANG: "en_US.UTF-8",
        LOGNAME: user,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        SHELL: "/bin/bash",
        TMPDIR: `${path.join(this.folder, "tmp")}/`,
        USER: user,
        LOOK_MAIN: `${process.env.RUNNER_TEMP}/code-${this.version}/app.asar/dist/main.js`,
        ...journeyAppEnvironment({
          accountOrigin,
          dataDirectory: path.join(this.folder, "data"),
          extraCertificateAuthorities: authority,
          portalOrigin: `https://portal.${domain}`,
          runtime: `${process.env.RUNNER_TEMP}/res-${this.version}/personal-runtime`,
        }),
      },
      executablePath: createRequire(path.join(desktop, "package.json"))("electron") as string,
      timeout: 60_000,
    });
    const keep = (chunk: Buffer) =>
      this.log.push(chunk.toString("utf8").replace(/^(?=.)/gmu, `${clock()} `));
    this.app.process().stdout?.on("data", keep);
    this.app.process().stderr?.on("data", keep);
    await this.app.firstWindow({ timeout: 60_000 });
    say(this.name, "started, process", this.app.process().pid);
  }

  /** The window a person looks at: the app's own page with the most on it. */
  async page(): Promise<Page> {
    let best: Page | null = null;
    let most = -1;
    for (const page of this.app.windows()) {
      if (!page.url().startsWith("app://")) continue;
      const length = await page.evaluate(() => document.body.innerText.length).catch(() => -1);
      if (length > most) [best, most] = [page, length];
    }
    if (!best) throw new Error(`${this.name} shows no window`);
    return best;
  }
  async text(): Promise<string> {
    const page = await this.page();
    // While the window keeps its last picture, a person sees that and nothing under it.
    return (
      await page.evaluate(() => {
        const still = document.querySelector<HTMLElement>(".still-window");
        return still ? `[picture] ${still.innerText}` : document.body.innerText;
      })
    ).replace(/\s+/gu, " ");
  }
  async snapshot(): Promise<Snapshot> {
    const page = await this.page();
    return page.evaluate(async () => {
      const answer = await (
        window as unknown as { opensteerDesktop: { getDeploymentAccessSnapshot(): Promise<never> } }
      ).opensteerDesktop.getDeploymentAccessSnapshot();
      const wrapped = answer as { value?: never; data?: never };
      return wrapped.value ?? wrapped.data ?? answer;
    });
  }
  async picture(name: string): Promise<void> {
    const page = await this.page().catch(() => null);
    await page
      ?.screenshot({ path: path.join(out, `${name}-${this.letter}.png`), timeout: 10_000 })
      .catch(() => undefined);
  }

  /** A question or a command to Opensteer, as this window itself asks it, with the person's own sign-in. */
  async #ask(name: string, body: object, read: boolean): Promise<never> {
    const page = await this.page();
    const answer = await page.evaluate(
      async ({ body, deployment, name, read }) => {
        const query = read ? `?input=${encodeURIComponent(JSON.stringify(body))}` : "";
        const response = await fetch(
          `${location.origin}/host/${deployment}/v1/rpc/${name}${query}`,
          {
            headers: {
              "x-opensteer-api-current": "81",
              "x-opensteer-api-version": "81",
              "x-opensteer-desktop-request": crypto.randomUUID(),
              ...(read ? {} : { "content-type": "application/json" }),
            },
            method: read ? "GET" : "POST",
            ...(read ? {} : { body: JSON.stringify(body) }),
          },
        );
        return { status: response.status, text: await response.text() };
      },
      { body, deployment, name, read },
    );
    if (answer.status !== 200)
      throw new Error(`${name}: ${answer.status} ${answer.text.slice(0, 300)}`);
    return (JSON.parse(answer.text) as { data: never }).data;
  }
  ask<T>(name: string, body: object = {}): Promise<T> {
    return this.#ask(name, body, true);
  }
  act<T>(type: string, body: object = {}): Promise<T> {
    return this.#ask("commands.dispatch", { idempotencyKey: randomUUID(), type, ...body }, false);
  }

  /** The person signs in: the app opens their browser, which hands the app its callback. */
  async signIn(button: string): Promise<void> {
    const page = await this.page();
    const opened = await openedByPress(
      this.app as unknown as ElectronAppCalls,
      `${accountOrigin}/api/auth/oauth2/authorize`,
      () => page.getByRole("button", { exact: true, name: button }).last().click(),
      60_000,
    );
    const own = new URL(opened);
    for (const name of ["provider", "login_hint"]) own.searchParams.delete(name);
    const { callback } = await signInAtAccount({
      authorizeUrl: own.toString(),
      email: this.who.email,
      password: this.who.password,
      tls: { ca: readFileSync(authority, "utf8") },
    });
    await this.app.evaluate(emitOpenUrl, callback);
    say(this.name, "signed in");
  }

  /** From the first screen to the New task page, by the button each step offers. */
  async setUp(first: string): Promise<void> {
    await until("the first screen", 120_000, async () =>
      (await this.text()).includes("Continue with Google"),
    );
    await this.signIn("Continue with Google");
    const offered = [first, "Continue", "Skip for now", "Open Opensteer"];
    // A computer added to an Opensteer can show that Opensteer's page before its own first step.
    let begun = false;
    await until("the New task page", 300_000, async () => {
      if (begun && (await this.text()).includes("What do you want to get done")) return true;
      const page = await this.page();
      for (const name of offered) {
        const button = page
          .getByRole("button", { exact: true, name })
          .or(page.getByRole("link", { exact: true, name }))
          .first();
        if ((await button.isVisible()) && (await button.isEnabled())) {
          await button.click({ timeout: 3_000 });
          if (name === first) begun = true;
          say(this.name, "pressed", name);
          await pause(1_500);
          return false;
        }
      }
      return false;
    });
    say(this.name, "is set up");
  }

  async goTo(place: string): Promise<Page> {
    const page = await this.page();
    await page.evaluate((to) => {
      history.pushState(null, "", to);
      dispatchEvent(new PopStateEvent("popstate"));
    }, place);
    return page;
  }
}

let deployment = "";
const a = new Computer("A");
const b = new Computer("B");
const c = new Computer("C");
const refusedScene = process.env.SWITCH_SCENE === "refused";
const verdict: Record<string, unknown> = {};

const execution = (computer: Computer) => ({
  accessMode: "full-access",
  harnessInstanceId: computer.harnessId,
  modelSelection: { modelId: "claude-opus-5-6", options: {}, providerId: "anthropic" },
});
/** The person's computers, as Opensteer lists the places a task can run on. */
async function environments(from: Computer): Promise<readonly Environment[]> {
  const { data } = await from.ask<{ data: { environments: readonly Environment[] } }>(
    "resources.detail.get",
    { kind: "environment" },
  );
  return data.environments;
}
async function startTask(from: Computer, on: Computer, text: string): Promise<string> {
  const started = await from.act<{ thread: { id: string } }>("thread.start", {
    content: [{ text, type: "text" }],
    environmentId: on.environmentId,
    execution: execution(on),
  });
  return started.thread.id;
}
interface Task {
  readonly thread: { readonly status: string; readonly environmentId: string };
  readonly items?: readonly Item[];
}
const task = (from: Computer, threadId: string) =>
  from.ask<Task>("thread.snapshot.get", { threadId });

/** The AI account each computer uses: the stand-in, signed in with this run's key. */
async function giveModel(home: Computer, on: Computer): Promise<void> {
  const made = await home.act<{ harness?: { id: string }; harnessInstanceId?: string }>(
    "harness.create",
    {
      config: { baseUrl: "http://127.0.0.1:4190" },
      driverKind: "claude",
      environmentId: on.environmentId,
      // The engine's first account on each computer. A switch takes the one for the other.
      name: harnessDriverLabel("claude"),
      sourceId: "anthropic-compatible",
      stateKind: "isolated",
    },
  );
  on.harnessId = made.harness?.id ?? made.harnessInstanceId ?? "";
  const which = { environmentId: on.environmentId, harnessInstanceId: on.harnessId };
  await until("the sign-in to the AI begins", 60_000, () =>
    home.act("harness.authentication.begin", {
      ...which,
      connectionSlot: "primary",
      methodId: "claude-api-key",
    }),
  );
  await home.act("harness.authentication.submit", { ...which, value: modelKey });
  say(on.name, "has its AI account");
}

/** A browser of the same person, without a window: signed in to the account, then in Opensteer. */
class WebPage {
  readonly letter = "web";
  readonly name = "The web page";
  browser!: Browser;
  shown!: Page;
  async start(): Promise<void> {
    this.browser = await chromium.launch();
    const context = await this.browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { height: 820, width: 1180 },
    });
    this.shown = await context.newPage();
    await this.shown.goto(`${accountOrigin}/sign-in/app-review`);
    await this.shown.locator("input[name=email]").first().fill(journeyAccount.email);
    await this.shown.locator("input[type=password]").first().fill(journeyAccount.password);
    await this.shown.locator('form[action$="/sign-in/app-review"] button').first().click();
    await this.shown.waitForLoadState();
    await this.shown
      .goto(`https://portal.${domain}/auth/sign-in?silent=1`, { waitUntil: "domcontentloaded" })
      .catch(() => undefined);
    await until("Opensteer in the browser", 60_000, async () =>
      (await this.text()).includes("What do you want to get done"),
    );
    say(this.name, "is in Opensteer");
  }
  page(): Promise<Page> {
    return Promise.resolve(this.shown);
  }
  async text(): Promise<string> {
    return (await this.shown.evaluate(() => document.body.innerText)).replace(/\s+/gu, " ");
  }
  async picture(name: string): Promise<void> {
    await this.shown
      ?.screenshot({ path: path.join(out, `${name}-web.png`), timeout: 10_000 })
      .catch(() => undefined);
  }
  async answers(): Promise<boolean> {
    return this.shown.evaluate(async () => {
      const response = await fetch("/v1/rpc/personal.shell.get?input=%7B%7D", {
        headers: { "x-opensteer-api-current": "81", "x-opensteer-api-version": "81" },
      });
      return response.ok;
    });
  }
}
const web = new WebPage();

/** What a person sees in that window, one line for each change. */
function watch(computer: Pick<Computer, "letter" | "text"> | WebPage): () => void {
  let going = true;
  let before = "";
  void (async () => {
    while (going) {
      const now = await computer
        .text()
        .then((text) => {
          const where = /Run on (.{1,24}?) (?:Add|Set|Start|Your)/u.exec(text)?.[1];
          const switching = /Switching to .{0,60}/u.exec(text)?.[0] ?? "";
          return /What do you want to get done/u.test(text)
            ? `works, on ${where ?? "?"} ${switching}`
            : `shows: ${/This isn[’']t available.{0,60}|Couldn[’']t confirm this message/u.exec(text)?.[0] ?? ""} ${text.slice(0, 200)}`;
        })
        .catch((error: unknown) => `(${String(error).split("\n")[0]!.slice(0, 90)})`);
      if (now !== before) {
        appendFileSync(
          path.join(out, `window-${computer.letter}.log`),
          masked(`${clock()} ${now}\n`),
        );
        before = now;
      }
      await pause(250);
    }
  })();
  return () => {
    going = false;
  };
}

/** Each step of the switch with its time: as the Home that is left says it, and as the app that takes over does. */
function steps(word: string, from: Computer, to: Computer): () => void {
  let going = true;
  const follow = (who: string, look: () => Promise<unknown>) =>
    void (async () => {
      for (let before = ""; going; await pause(150)) {
        const now = JSON.stringify(await look().catch(() => "no answer"));
        if (now === before) continue;
        before = now;
        say(word, "STEP", who, now);
      }
    })();
  follow(`Home of ${from.name}:`, async () => {
    const { mainComputer } = await from.ask<{
      mainComputer?: { state: string; change: { step: string; whileWorking?: true } | null };
    }>("personal.shell.get");
    const change = mainComputer?.change;
    return [mainComputer?.state, change?.step, change?.whileWorking ? "agents go on" : undefined];
  });
  follow(`app of ${to.name}:`, async () => {
    const standing = (await to.snapshot()).mainComputer;
    return [standing?.here, standing?.move?.step, standing?.move?.problem ?? undefined];
  });
  return () => {
    going = false;
  };
}

/** What a computer's own page says beside its Switch button. */
async function besideSwitch(from: Computer, to: Computer): Promise<string> {
  const page = await from.goTo("/settings/devices");
  await page
    .locator("a.devices-row--machine")
    .filter({ hasText: to.name })
    .first()
    .click({ timeout: 20_000 });
  await page
    .getByRole("button", { name: /^(Switch|Run your agents here)$/u })
    .first()
    .waitFor({ timeout: 30_000 });
  return /Run your agents here .{0,160}/u.exec(await from.text())?.[0] ?? "nothing";
}

/** Pages nobody should see during a switch, with the window and the time they stood there. */
function wrongPages(): string[] {
  const wrong =
    /Where should your agents run|may have been deleted|can[’']t be reached|Couldn[’']t confirm this message/u;
  return ["A", "B", "C", "web"].flatMap((letter) => {
    const file = path.join(out, `window-${letter}.log`);
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => wrong.test(line))
      .map((line) => `${letter} ${line.slice(0, 10)} ${wrong.exec(line)![0]}`);
  });
}

/** Which Home answers at Opensteer's one address now; null while none does. */
async function answering(): Promise<string | null> {
  const response = await fetch(
    `https://connect-${deployment.slice(4)}.connect.${domain}/.well-known/opensteer`,
  ).catch(() => null);
  const body = response?.ok ? await response.text() : "";
  return /"hostInstanceId":"([^"]+)"/u.exec(body)?.[1] ?? null;
}

/** What the page beside Switch goes by when it says which AI isn't signed in on the other computer. */
async function saysWhoWaits(when: string): Promise<void> {
  type Row = Record<string, unknown> & { id: string };
  const list = async (kind: string, key: string) =>
    (await a.ask<{ data: Record<string, readonly Row[]> }>("resources.detail.get", { kind })).data[
      key
    ] ?? [];
  const homes = await list("environment", "environments");
  const accounts = await list("harness", "harnesses");
  const catalogs = await list("harness-catalog", "environments");
  const shell = await a.ask<{ tasks: readonly Row[] }>("personal.shell.get");
  say("hint", when, "beside Switch:", (await besideSwitch(a, b)).slice(0, 200));
  for (const home of homes) {
    const drivers = home.harnessDrivers as readonly { driverKind: string; readiness: string }[];
    const known = catalogs.find(({ id }) => id === home.id)?.harnessCatalogs as
      readonly { harnessInstanceId: string; status: string }[] | undefined;
    say("hint", when, String(home.name), "kind", home.kind, "connected", home.connected);
    say("hint", when, "  may", JSON.stringify(home.can));
    say("hint", when, "  engines", drivers.map((d) => `${d.driverKind}:${d.readiness}`).join(" "));
    say(
      "hint",
      when,
      "  accounts",
      JSON.stringify(
        known?.map(({ harnessInstanceId, status }) => {
          const one = accounts.find(({ id }) => id === harnessInstanceId);
          return `${String(one?.driverKind)}/${String(one?.name)}/${String(one?.stateKind)}: ${status}`;
        }),
      ),
    );
  }
  say(
    "hint",
    when,
    "accounts in all:",
    JSON.stringify(
      accounts.map(
        (one) =>
          `${String(one.driverKind)}/${String(one.stateKind)} on ${String(homes.find(({ id }) => id === one.environmentId)?.name)}, enabled ${String(one.enabled)}`,
      ),
    ),
  );
  say(
    "hint",
    when,
    "tasks:",
    JSON.stringify(
      shell.tasks.map((one) => [
        one.status,
        accounts.find(({ id }) => id === one.harnessInstanceId)?.driverKind ?? "no account known",
      ]),
    ),
  );
}

/** Where a file of that name lies in the computer's home folder: a task can have a folder of its own. */
function found(computer: Computer, name: string): string[] {
  const home = path.join(computer.folder, "home");
  try {
    return execFileSync(
      "/usr/bin/find",
      [home, "-name", "Library", "-prune", "-o", "-type", "f", "-name", name, "-print"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    )
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** One switch, begun in the window of the computer that is left, and everything asked of it after. */
async function switchOver(word: string, from: Computer, to: Computer): Promise<void> {
  const result: Record<string, unknown> = {};
  verdict[word] = result;
  const lines = from.log.length;
  const processBefore = from.app.process().pid;
  const homeBefore = await answering();
  const long = `${word}-long`;
  // The AI account can still be connecting right after its key was given; Opensteer refuses a task until then.
  const work = await until("a task starts", 60_000, () =>
    startTask(
      from,
      from,
      `RUN: for i in $(seq 1 900); do date -u +%T >> ${long}.beat; sleep 1; done`,
    ),
  );
  // A computer that was left keeps the folder it had, set aside: the longest file is the live one.
  const beats = (computer: Computer) =>
    Math.max(
      0,
      ...found(computer, `${long}.beat`).map(
        (file) => readFileSync(file, "utf8").split("\n").length - 1,
      ),
    );
  await until("the agent works", 90_000, async () => beats(from) > 5).catch(
    async (error: unknown) => {
      say(word, "files of the agent:", found(from, "*.beat").join(" ") || "none");
      const now = await task(from, work).catch(String);
      say(word, "its task:", JSON.stringify(now).slice(-3_000));
      throw error;
    },
  );
  say(word, "the agent writes to", found(from, `${long}.beat`).join(" "));
  say(word, "an agent works on", from.name);

  say(word, "beside Switch:", await besideSwitch(from, to));
  const stepsEnd = steps(word, from, to);
  const page = await from.page();
  const button = page.getByRole("button", { name: /^(Switch|Run your agents here)$/u }).first();
  await button.click({ timeout: 30_000 });
  const pressed = Date.now();
  const since = () => Math.round((Date.now() - pressed) / 100) / 10;
  say(word, "Switch pressed on", from.name);
  await from.picture(`${word}-1-pressed`);

  // In the pause the person goes on writing, in the window of the computer that is left.
  const inPause = `${word}-from-the-pause`;
  const written = (async () => {
    await until("the pause", 240_000, async () =>
      /Agents (are paused|pause for)/u.test(await from.text()),
    );
    result.pauseAfterSeconds = since();
    const page = await from.goTo("/");
    const box = page.locator("[contenteditable=true]:visible, textarea:visible").last();
    await box.click({ timeout: 3_000 });
    await page.keyboard.type(`RUN: echo ${inPause}`);
    await page.keyboard.press("Enter");
    say(word, "a new task is written in the pause");
    await from.picture(`${word}-2-pause`);
    return true;
  })().catch((error: unknown) => {
    say(word, "nothing could be written in the pause:", String(error).slice(0, 200));
    return false;
  });

  let asked = false;
  await until(`${to.name} is the main computer`, 300_000, async () => {
    const standing = (await to.snapshot()).mainComputer;
    if (!asked && standing?.move?.problem === "sign-in") {
      asked = true;
      say(word, to.name, "asks for the sign-in");
      await to.signIn("Sign in");
    }
    // The app says so before the new Home can be reached: that one has to answer.
    const home = await answering();
    return standing?.here === "main" && home && home !== homeBefore;
  });
  result.mainAfterSeconds = since();
  const changed = Date.now();
  say(word, to.name, "is the main computer,", since(), "s after the press");
  setTimeout(stepsEnd, 20_000);

  // 1. The computer that was left, with its app still running.
  let refusal = "";
  let listed = "";
  let looking = true;
  void (async () => {
    for (; looking; await pause(500)) {
      const now = await environments(to).then(
        (all) => {
          const row = all.find(({ name }) => name === from.name);
          return row
            ? `${row.connected ? "connected" : "not connected"}${row.id === from.environmentId ? "" : ", under a new number"}`
            : "not listed";
        },
        (error: unknown) => `(${String(error).slice(0, 90)})`,
      );
      if (now === listed) continue;
      listed = now;
      say(word, to.name, "lists", from.name, "as", now);
    }
  })();
  const again = await until(`a task on ${from.name} again`, 240_000, async () => {
    const threadId = await startTask(to, from, `RUN: echo ${word}-again on $HOME`).catch(
      async (error: unknown) => {
        const now = String(error).slice(0, 260);
        if (now !== refusal) say(word, "no task on", from.name, "yet:", (refusal = now));
        await pause(3_000);
        throw error;
      },
    );
    return threadId;
  }).catch((error: unknown) => {
    result.leftComputer = String(error).slice(0, 400);
    return null;
  });
  if (again) {
    const answer = await until("its answer", 120_000, async () => {
      const now = await task(to, again);
      const said = JSON.stringify(now.items ?? []);
      return now.thread.status === "idle" && said.includes("Came back") ? said : null;
    }).catch(async (error: unknown) => {
      result.leftComputer = `${String(error).slice(0, 300)} ${JSON.stringify((await task(to, again)).thread).slice(0, 500)}`;
      return null;
    });
    if (answer) {
      result.leftComputer = "a task ran";
      result.leftComputerRanAfterSeconds = Math.round((Date.now() - changed) / 100) / 10;
      result.leftComputerItWas = answer.includes(`/${from.letter}/home`);
    }
  }
  looking = false;
  result.sameProcess =
    from.app.process().pid === processBefore && from.app.process().exitCode === null;
  say(word, "the computer that was left:", JSON.stringify(result));
  await from.picture(`${word}-3-left`);
  await to.picture(`${word}-3-main`);

  // 2. What was written in the pause.
  if (await written)
    result.fromThePause = await until("the task from the pause", 90_000, async () => {
      const shell = JSON.stringify(await to.ask("personal.shell.get"));
      const ran =
        existsSync(path.join(root, "model.log")) &&
        readFileSync(path.join(root, "model.log"), "utf8");
      // Naming the task asks the AI too: only the tool's own line says that it ran.
      return shell.includes(inPause) &&
        ran &&
        new RegExp(`^\\S+ .*echo ${inPause} tool_use$`, "mu").test(ran)
        ? "arrived and ran"
        : null;
    }).catch((error: unknown) => String(error).slice(0, 200));
  else result.fromThePause = "not written";

  // 3. The agent that was cut off.
  const had = beats(to);
  result.agentWentOn = await until(
    "the agent goes on",
    90_000,
    async () => beats(to) > had + 5 && "yes",
  ).catch((error: unknown) => String(error).slice(0, 200));
  await to.act("thread.stop", { threadId: work }).catch(() => undefined);
  const said = from.log.slice(lines).join("");
  result.stopNotConfirmed = /Couldn't confirm that one task|runner-shutdown-unconfirmed/u.test(
    said,
  );
  say(word, "done:", JSON.stringify(result));
}

/** One switch that everybody else only watches: who is in Opensteer again by itself, and after how long. */
async function switchWatched(
  word: string,
  from: Computer,
  to: Computer,
  refuseSeconds: number,
): Promise<void> {
  const result: Record<string, unknown> = {};
  verdict[word] = result;
  const refusals = path.join(root, "refused.jsonl");
  const lineOf = (what: string) =>
    existsSync(refusals)
      ? readFileSync(refusals, "utf8")
          .split("\n")
          .find((line) => line.includes(`"REFUSING":"${what}"`))
      : undefined;
  if (refuseSeconds)
    writeFileSync(
      path.join(root, "refuse.json"),
      JSON.stringify({ id: word, path: "/v1/auth/", seconds: refuseSeconds }),
    );
  say(word, "beside Switch:", await besideSwitch(from, to));
  const stepsEnd = steps(word, from, to);
  await (
    await from.page()
  )
    .getByRole("button", { name: /^(Switch|Run your agents here)$/u })
    .first()
    .click({ timeout: 30_000 });
  const pressed = Date.now();
  const homeBefore = await answering();
  say(word, "Switch pressed on", from.name);
  await until("agents rest", 240_000, async () =>
    /Agents (are paused|pause for)/u.test(await from.text()),
  );
  for (const one of [a, b, c, web]) await one.picture(`${word}-1-pause`);
  let asked = false;
  await until(`${to.name} is the main computer`, 300_000, async () => {
    const standing = (await to.snapshot()).mainComputer;
    if (!asked && standing?.move?.problem === "sign-in") {
      asked = true;
      say(word, to.name, "asks for the sign-in");
      await to.signIn("Sign in");
    }
    const home = await answering();
    return standing?.here === "main" && home && home !== homeBefore;
  });
  const changed = Date.now();
  result.mainAfterSeconds = Math.round((changed - pressed) / 100) / 10;
  say(word, to.name, "is the main computer,", result.mainAfterSeconds, "s after the press");
  // Nobody presses anything from here on.
  const again = async (who: Computer | WebPage) => {
    const answers =
      who instanceof WebPage
        ? () => who.answers()
        : () => who.ask("personal.shell.get").then(() => true);
    const fine = async () =>
      (await answers()) &&
      !/^\[picture\]|Open Opensteer Your agents|Sign in again|sign-in .{0,30}ended|isn[’']t available|can[’']t be reached|Reconnecting|Checking this computer/iu.test(
        await who.text(),
      );
    const began = await until(`${who.name} is in Opensteer again`, 240_000, async () => {
      if (!(await fine())) return false;
      await pause(3_000);
      return (await fine()) && Date.now() - 3_000;
    }).catch((error: unknown) => String(error).slice(0, 200));
    const text = await who.text().catch(String);
    say(
      word,
      who.name,
      typeof began === "number" ? "is in Opensteer again" : began,
      "|",
      text.slice(0, 160),
    );
    if (typeof began !== "number") return { byItself: false, shows: text.slice(0, 300) };
    const ended = lineOf("ends");
    const at = ended && (JSON.parse(ended) as { at: string }).at;
    const day = new Date().toISOString().slice(0, 11);
    return {
      byItself: true,
      secondsAfterTheChange: Math.round((began - changed) / 100) / 10,
      ...(refuseSeconds && at
        ? { secondsAfterTheRefusals: Math.round((began - Date.parse(`${day}${at}Z`)) / 100) / 10 }
        : {}),
    };
  };
  const others = [from, c, web];
  const came = await Promise.all(others.map(again));
  others.forEach((who, index) => (result[who.letter] = came[index]));
  result.refusalsBegan = lineOf("begins") ?? null;
  result.refusalsEnded = lineOf("ends") ?? null;
  stepsEnd();
  for (const one of [a, b, c, web]) await one.picture(`${word}-2-after`);
  say(word, "done:", JSON.stringify(result));
}

/** The refused scene is played to its end: what follows belongs to the other one. */
class SceneOver extends Error {}

let shots = 0;
/** One picture, and beside it the names of all that can be pressed there. */
async function shot(on: Computer, name: string): Promise<void> {
  let before = "";
  let still = 0;
  for (const end = Date.now() + 12_000; still < 3 && Date.now() < end; await pause(350)) {
    const now = await (await on.page()).evaluate(() => `${document.querySelectorAll('[class*="skeleton"],[aria-busy="true"]').length}|${document.body.innerText}`).catch(() => "");
    still = now === before && now.startsWith("0|") ? still + 1 : 0;
    before = now;
  }
  await on.picture(`${String(++shots).padStart(2, "0")}-${name}`);
  const list = await (
    await on.page()
  ).evaluate(() =>
    [...([...document.querySelectorAll<HTMLElement>("[role=dialog],dialog[open]")].filter((one) => one.offsetParent !== null || one.matches("dialog")).at(-1) ?? document.body).querySelectorAll<HTMLElement>("button,a[href],input,textarea,[role=tab],[role=switch],[role=radio]")]
      .filter((element) => element.offsetParent !== null)
      .map((element) => {
        const name = (element.getAttribute("aria-label") ?? element.innerText ?? "").trim();
        const state = element.getAttribute("aria-checked") ?? element.getAttribute("aria-selected");
        return `${element.getAttribute("role") ?? element.tagName.toLowerCase()}:${name.slice(0, 50).replace(/\s+/gu, " ")}${state ? `=${state}` : ""}`;
      })
      .filter((line) => !line.endsWith(":")),
  );
  say(on.name, name, "|", [...new Set(list)].join(" ; ").slice(0, 1_500));
  say(on.name, name, "says |", (await on.text()).slice(0, 700));
}
async function press(on: Computer, name: string | RegExp, ms = 8_000): Promise<boolean> {
  const page = await on.page();
  const exact = typeof name === "string";
  const roles = ["button", "tab", "link", "menuitem", "radio", "switch"] as const;
  /** What lies on top comes first: a page behind a dialog can have the same names. */
  const top = async () => {
    const dialogs = page.locator('[role="dialog"]:visible, dialog[open]');
    const count = await dialogs.count();
    return count ? dialogs.nth(count - 1) : page.locator("body");
  };
  // A page may still be drawing it.
  await until("it is there", 5_000, async () => {
    for (const role of roles) if (await page.getByRole(role, { exact, name }).first().isVisible().catch(() => false)) return true;
    return false;
  }).catch(() => undefined);
  for (const role of roles) {
    const found = (await top()).getByRole(role, { exact, name }).first();
    if (!(await found.isVisible().catch(() => false))) continue;
    await found.click({ timeout: ms });
    say(on.name, "pressed", role, String(name));
    return true;
  }
  for (const role of ["button", "tab", "link", "menuitem", "radio", "switch"] as const) {
    const found = page.getByRole(role, { exact, name }).first();
    if (!(await found.isVisible().catch(() => false))) continue;
    await found.click({ timeout: ms });
    say(on.name, "pressed", role, String(name));
    return true;
  }
  // A whole row that can be pressed, found by the words a person reads on it.
  const words = typeof name === "string" ? new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\s*$`, "u") : name;
  const row = (await top()).locator("a[href], button, [role=button], [role=option], [role=menuitem]").filter({ hasText: words }).first();
  if (await row.isVisible().catch(() => false)) {
    await row.click({ timeout: ms });
    say(on.name, "pressed by its words", String(name));
    return true;
  }
  say(on.name, "has nothing called", String(name));
  return false;
}
const checks: Record<string, unknown> = {};
/** A made-up agent asks to connect by signing in: its page in a browser, the person's answer in the app. */
interface AgentOutside {
  /** Uses a tool once more: "TOOL ok", or "REFUSED" and why. */
  readonly tool: () => Promise<string>;
}
async function connects(on: Computer, address: string, name: string, stay = false): Promise<AgentOutside | null> {
  const child = spawn("pnpm", ["exec", "tsx", path.join(import.meta.dirname, "../look/mcp-client.ts"), address, name, "--stay"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  let heard = "";
  child.stdout?.on("data", (chunk: Buffer) => (heard += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => say("client says", chunk.toString().slice(0, 300)));
  const hears = (what: string, ms: number) =>
    until(`the client says ${what}`, ms, async () => {
      if (heard.includes("FAILED")) throw new Error(heard.slice(heard.indexOf("FAILED")).slice(0, 300));
      return heard.includes(what);
    }).then(
      () => (say("CLIENT", what), true),
      () => (say("CLIENT NOT", what, "|", heard.replace(/AUTHORIZE \S+/u, "AUTHORIZE …").slice(0, 300)), false),
    );
  checks["step 8: the client asks"] = await hears("AUTHORIZE ", 40_000);
  const url = /AUTHORIZE (\S+)/u.exec(heard)?.[1];
  if (!url) return null;
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ ignoreHTTPSErrors: true, viewport: { height: 720, width: 900 } })).newPage();
  try {
    await page.goto(url, { timeout: 30_000 });
    await pause(2_500);
    const text = (await page.evaluate(() => document.body.innerText)).replace(/\s+/gu, " ");
    await page.screenshot({ path: path.join(out, `${String(++shots).padStart(2, "0")}-8-in-the-browser.png`) });
    say("the browser's page says |", text.slice(0, 500));
    const code = /\b(\d{3})[ -]?(\d{3})\b/u.exec(text)?.slice(1).join("");
    say("a code of six digits is there:", Boolean(code));
    // `stay`: the connect page is still open and says itself who asks.
    if (!stay) await on.goTo("/");
    else await shot(on, "8-connect-page-while-it-asks");
    if (!stay || !(await press(on, "Review"))) {
      if (!(await press(on, /asking to connect/u))) await on.goTo("/settings/external-agents");
      await shot(on, "8-who-waits");
      await press(on, new RegExp(`Review|${name}`, "u"));
    }
    const asks = await on.page();
    const field = asks.getByRole("textbox", { name: /code/iu }).or(asks.getByPlaceholder(/code/iu)).first();
    await field.waitFor({ timeout: 10_000 }).catch(() => say(on.name, "NO FIELD FOR THE CODE"));
    await shot(on, "8-permission");
    if (code) await field.fill(code).catch((error: unknown) => say("the code didn't go in", String(error).slice(0, 200)));
    await pause(1_600);
    await shot(on, "8-permission-with-code");
    const claims = /calls itself[^.]{0,60}/u.exec(await on.text())?.[0];
    const doubts = /[^.]{0,40}(couldn.t verify|not verified|isn.t verified|can.t confirm)[^.]{0,60}/iu.exec(await on.text())?.[0];
    say(on.name, "says whose name it is:", claims ?? "NOTHING", "| and:", doubts ?? "nothing");
    checks["step 8: the permission page says it is only the name it gives itself"] = Boolean(claims);
    await asks.getByRole("button", { exact: true, name: "Allow" }).last().scrollIntoViewIfNeeded({ timeout: 5_000 }).catch(() => undefined);
    await shot(on, "8-permission-scrolled-to-allow");
    await press(on, "Allow");
    checks["step 8: connected"] = await hears("CONNECTED", 40_000);
    checks["step 8: a tool answers"] = await hears("TOOL ok", 40_000);
    await page.screenshot({ path: path.join(out, `${String(++shots).padStart(2, "0")}-8-browser-after.png`) }).catch(() => undefined);
    const itself = await until("the app says connected", 20_000, async () =>
      /\bis connected/u.test(await on.text())
        ? "in words"
        : /\/settings\/external-agents\/[^/?#]+/u.test((await on.page()).url()) && /Disconnect/u.test(await on.text())
          ? "by the page it shows"
          : null,
    ).catch(() => null);
    say(on.name, "says by itself that it is connected:", itself ?? "NO");
    checks["step 8: the app says by itself that it is connected"] = Boolean(itself);
    await shot(on, "8-after");
  } finally {
    await browser.close().catch(() => undefined);
  }
  return {
    tool: async () => {
      let line = "";
      // ERROR is no clear answer, such as no contact: asked once more, and never taken for a no.
      for (let tries = 0; tries < 2; tries++) {
        if (child.exitCode !== null) return "THE CLIENT HAS ENDED";
        const from = heard.length;
        child.stdin?.write("\n");
        line = await until("the client answers", 45_000, async () => /^(TOOL ok|(REFUSED|ERROR|FAILED).*)$/mu.exec(heard.slice(from))?.[0]).catch(() => "NO ANSWER IN 45 s");
        say("CLIENT, asked to use a tool again:", line.slice(0, 220));
        if (!line.startsWith("ERROR")) break;
        await pause(3_000);
      }
      return line;
    },
  };
}
/** Presses something on the agent's page and looks what that does to the agent. */
async function acts(on: Computer, agent: AgentOutside | null, name: string | RegExp, picture: string, wanted: "TOOL ok" | "REFUSED"): Promise<void> {
  const what = typeof name === "string" ? name : name.source.replace(/\W/gu, "");
  checks[`the agent's page has ${what}`] = await press(on, name);
  await shot(on, picture);
  // A question before it, if it asks one.
  if (what === "Disconnect" && (await press(on, name, 3_000))) await shot(on, `${picture}-confirmed`);
  if (!agent) return;
  await pause(2_000);
  const line = await agent.tool();
  checks[`after ${what} a tool is ${wanted === "TOOL ok" ? "allowed" : "refused"}`] = line.startsWith(wanted);
}
/** Opens the agent's own page from the list, by the link that leads there. */
async function agentPage(on: Computer, name: string): Promise<void> {
  await on.goTo("/settings/external-agents");
  await shot(on, "8-agents");
  const row = (await on.page()).locator('a[href*="/settings/external-agents/"]').filter({ hasText: name }).last();
  await row.waitFor({ timeout: 5_000 }).catch(() => undefined);
  if (await row.isVisible().catch(() => false)) await row.click();
  else await press(on, new RegExp(name, "u"));
}
/** What the person's last Copy put on this Mac's clipboard. */
async function clipboardOf(on: Computer): Promise<string> {
  // The copy goes through the page and the app: it is there a moment after the press.
  const text = await until("something on the clipboard", 4_000, async () => (await on.app.evaluate(({ clipboard }) => clipboard.readText())) || null).catch(() => "");
  const kind = /^https?:\/\/\S+$/u.test(text.trim()) ? `an address, ${new URL(text.trim()).protocol}//${/^(127\.|localhost)/u.test(new URL(text.trim()).hostname) ? "this Mac" : "outside"}, path ${new URL(text.trim()).pathname}` : `not an address: ${text.slice(0, 80)}`;
  say(on.name, "the clipboard holds", kind);
  return text.trim();
}
/** The address agents use, as the app shows it. */
async function addressOf(on: Computer): Promise<string | null> {
  const seen = await (
    await on.page()
  ).evaluate(() => [document.body.innerText, ...[...document.querySelectorAll("input")].map((input) => input.value)].join("\n"));
  const all = [...new Set(seen.match(/https?:\/\/[^\s"'<>]+\/mcp\b/gu) ?? [])];
  say(on.name, "addresses for agents:", all.length, all.map((one) => new URL(one).protocol + "//" + (new URL(one).hostname === "127.0.0.1" ? "this Mac" : "outside")).join(" "));
  return all[0] ?? null;
}
async function quit(on: Computer, word: string): Promise<void> {
  const child = on.app.process();
  const mine = () =>
    execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line.includes(`${on.folder}/`) || line.trim().startsWith(`${child.pid} `));
  const before = mine().length;
  const began = Date.now();
  void on.app.evaluate(quitApp).catch(() => undefined);
  const ended = await until("the app ends", 60_000, async () => child.exitCode !== null).catch(() => false);
  const seconds = Math.round((Date.now() - began) / 100) / 10;
  await pause(3_000);
  const left = mine();
  for (const line of left.slice(0, 8)) say(on.name, "LEFT", line.trim().slice(0, 180));
  checks[`${word}: quits, nothing left`] = ended === true && left.length === 0;
  (on as { app: unknown }).app = undefined;
  say(on.name, word, "quit:", ended, "after", seconds, "s, processes", before, "->", left.length);
}
async function open(on: Computer, version: "old" | "new"): Promise<void> {
  on.version = version;
  await on.start();
  const what = await on.app.evaluate(({ app: it }) => it.getAppPath());
  say(on.name, "runs", version, what);
}
async function lookScene(): Promise<void> {
  verdict.checks = checks;
  // What the other part left in this throwaway Mac's home folder is not this one's.
  const home = path.join(process.env.HOME ?? "", "Opensteer");
  if (existsSync(home)) renameSync(home, `${home} before ${process.env.SWITCH_SCENE}`);
  try {
    if (process.env.SWITCH_SCENE === "lookone") await emptyHome();
    else await oldData();
  } finally {
    for (const [what, right] of Object.entries(checks)) say(right ? "OK" : "NO", what);
  }
}
/** Part one, the most important: an empty Home, an agent connected to the end, stopped, resumed, disconnected. */
async function emptyHome(): Promise<void> {
  await open(b, "new");
  await b.setUp("Use this computer");
  await shot(b, "4-empty-first-page");
  await b.goTo("/settings/external-agents");
  await press(b, "Connect an agent");
  await press(b, "URL");
  await shot(b, "7-address");
  const shown = await addressOf(b);
  await b.app.evaluate(({ clipboard }) => clipboard.clear());
  checks["the address can be copied"] = await press(b, "Copy");
  const copied = await clipboardOf(b);
  checks["the clipboard holds the address that is shown"] = copied === shown;
  const address = copied || shown;
  const agent = address ? await connects(b, address, "ChatGPT", true) : null;
  checks["step 8: an address"] = Boolean(address);
  await press(b, "Done", 3_000);
  await agentPage(b, "ChatGPT");
  await shot(b, "8-agent-page");
  if (await press(b, "Open")) {
    await shot(b, "8-agent-open");
    await acts(b, agent, /^Stop/u, "8-agent-stopped", "REFUSED");
    await acts(b, agent, /^Resume/u, "8-agent-resumed", "TOOL ok");
  }
  await agentPage(b, "ChatGPT");
  await acts(b, agent, /^Disconnect/u, "8-disconnect", "REFUSED");
  await quit(b, "empty");
}
/** Part two: what a person has from the last Beta, opened by the one looked at. */
async function oldData(): Promise<void> {
  await open(a, "old");
  await a.setUp("Use this computer");
  await shot(a, "old-first-page");
  deployment = await until("the Home's number", 60_000, async () => (await a.snapshot()).selectedDeploymentId);
  await until("it answers", 60_000, () => a.ask("personal.shell.get"));
  await a.act("browser.profile.create", { input: { name: "Mira's browser" } }).then(
    () => say("a browser profile is made"),
    (error: unknown) => say("NO PROFILE", String(error).slice(0, 300)),
  );
  await a.goTo("/settings/external-agents");
  await shot(a, "old-agents");
  await press(a, "Connect an agent");
  await shot(a, "old-connect");
  if (!(await press(a, "Use an access token"))) {
    await press(a, "Other agents");
    await shot(a, "old-connect-more");
    await press(a, "Access token");
  }
  await shot(a, "old-token-form");
  const field = (await a.page()).getByRole("textbox", { name: "Name" }).first();
  if (await field.isVisible().catch(() => false)) await field.fill("Research agent");
  await press(a, "Create token");
  await pause(2_500);
  say(a.name, "after Create token:", (await a.text()).slice(0, 300));
  await press(a, "Done");
  await a.goTo("/settings/external-agents");
  await shot(a, "old-agents-one");
  await quit(a, "old");

  await open(a, "new");
  checks["the new one opens the old data"] = Boolean(
    await until("the first page", 90_000, async () => /What do you want to get done/u.test(await a.text())).catch(() => false),
  );
  await shot(a, "1-new-on-old-data");
  await a.goTo("/settings/external-agents");
  checks["the agent is still there"] = (await a.text()).includes("Research agent");
  await agentPage(a, "Research agent");
  await shot(a, "2-agent");
  await a.goTo("/settings/sign-ins/browsers");
  await shot(a, "2-browsers");
  checks["the browser is still there"] = (await a.text()).includes("Mira's browser");
  await quit(a, "new on old data");
}

const postgres = await startJourneyPostgres({
  binDirectory: path.join(runtime, "postgres", "bin"),
  dataDirectory: path.join(root, "account-postgres"),
});
// The account service asks the stand-in wherever it would ask the tunnel provider.
const reach = globalThis.fetch;
const provider = "https://api.cloudflare.com/client/v4";
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return url.startsWith(`${provider}/`)
    ? reach(`http://127.0.0.1:4170${url.slice(provider.length)}`, init)
    : reach(input, init);
}) as typeof fetch;
let names: ReturnType<typeof setInterval> | undefined;
let account: Awaited<ReturnType<typeof startControlPlane>> | undefined;
let failure: unknown;
try {
  background("edge", path.join(root, "bin", "tunnel"), ["edge"], {
    API_TOKEN: edgeToken,
    INNER: "127.0.0.1:4170",
    OUTER: "127.0.0.1:4171",
    STATE: path.join(root, "edge.json"),
  });
  background("model", process.execPath, [path.join(import.meta.dirname, "model.mjs")], {
    SWITCH_MODEL_KEY: modelKey,
  });
  background(
    "front",
    "/usr/bin/sudo",
    [
      "-n",
      "/usr/bin/env",
      `SWITCH_ADDRESS=${address}`,
      `SWITCH_DOMAIN=${domain}`,
      `SWITCH_LOG=${path.join(root, "refused.jsonl")}`,
      `SWITCH_REFUSE=${path.join(root, "refuse.json")}`,
      `SWITCH_TLS=${path.join(root, "tls")}`,
      process.execPath,
      path.join(import.meta.dirname, "front.mjs"),
    ],
    {},
  );
  // Every name the account service makes at the stand-in resolves to this Mac.
  const known = new Set<string>();
  names = setInterval(() => {
    try {
      const { records } = JSON.parse(readFileSync(path.join(root, "edge.json"), "utf8")) as {
        records?: Record<string, { name: string }>;
      };
      for (const { name } of Object.values(records ?? {})) {
        if (known.has(name) || !/^[a-z0-9-]+\.connect\.[a-z0-9.-]+$/u.test(name)) continue;
        known.add(name);
        execFileSync("/usr/bin/sudo", ["-n", "/usr/bin/tee", "-a", "/etc/hosts"], {
          input: `${address} ${name}\n`,
          stdio: ["pipe", "ignore", "ignore"],
        });
      }
    } catch {
      // Not written yet, or being replaced: the next look finds it.
    }
  }, 300);
  account = await startControlPlane(
    loadControlPlaneConfig({
      ...accountServiceEnvironment({
        databaseUrl: await postgres.database("account"),
        port: 4142,
        publicOrigin: accountOrigin,
      }),
      OPENSTEER_CONNECT_CLOUDFLARE_API_TOKEN: edgeToken,
      OPENSTEER_CONNECT_DOMAIN: `connect.${domain}`,
      OPENSTEER_PORTAL_ORIGIN: `https://portal.${domain}`,
    }),
  );
  await until(
    "the account service answers",
    30_000,
    async () => (await reach(`${accountOrigin}/sign-in/app-review`)).ok,
  );
  say("the account service answers");
  if (process.env.SWITCH_SCENE?.startsWith("look")) {
    await lookScene();
    throw new SceneOver();
  }

  await a.start();
  await a.setUp("Use this computer");
  deployment = await until(
    "the Home's number",
    60_000,
    async () => (await a.snapshot()).selectedDeploymentId,
  );
  await until("computer A answers", 60_000, () => a.ask("personal.shell.get"));
  // B can be added once A is reached through its own address.
  await until("computer A is reached from outside", 180_000, async () => {
    const response = await reach(
      `https://connect-${deployment.slice(4)}.connect.${domain}/healthz`,
    );
    return response.status < 500;
  });
  await b.start();
  await b.setUp("Add this computer");
  const joined = async (count: number) =>
    until(`${count} computers`, 60_000, async () => {
      const { machines } = await a.ask<{
        machines: { kind?: string; name: string; selfRunnerId?: string | null }[];
      }>("machines.list");
      return machines.filter((row) => row.selfRunnerId).length >= count ? machines : null;
    });

  for (const row of await joined(2))
    if (row.selfRunnerId)
      await a.act("machine.rename", {
        machineId: row.selfRunnerId,
        name: row.kind === "home" ? a.name : b.name,
      });
  await until("both by name", 30_000, async () => {
    const all = await environments(a);
    for (const computer of [a, b])
      computer.environmentId = all.find(({ name }) => name === computer.name)?.id ?? "";
    return a.environmentId && b.environmentId;
  });
  if (refusedScene) {
    await c.start();
    await c.setUp("Add this computer");
    for (const row of await joined(3))
      if (row.selfRunnerId && row.name !== a.name && row.name !== b.name)
        await a.act("machine.rename", { machineId: row.selfRunnerId, name: c.name });
    await web.start();
    for (const one of [a, b, c, web]) await one.picture("0-ready");
    const stop = [a, b, c, web].map((one) => watch(one));
    await switchWatched("refused", a, b, 30);
    // A page in a browser signs itself in again once a minute at most (`oncePerMs` in
    // sign-in-stands.ts), then it asks the person. The way back asks about the switch, not that.
    await pause(60_000);
    await switchWatched("ordinary", b, a, 0);
    for (const end of stop) end();
    throw new SceneOver();
  }
  await giveModel(a, a);
  await until("a first task on Computer A", 60_000, () => startTask(a, a, "RUN: echo first"));
  await pause(4_000);
  if (process.env.SWITCH_SCENE === "hint") {
    for (const seconds of [0, 10, 20]) {
      await pause(seconds ? 10_000 : 0);
      await saysWhoWaits(`after ${seconds} s`);
    }
    await a.picture("hint-before");
    await giveModel(a, b);
    await pause(3_000);
    await saysWhoWaits("with an account");
    await a.picture("hint-after");
    throw new SceneOver();
  }
  verdict.beforeBHasItsAccount = await besideSwitch(a, b);
  say("before Computer B has its account, beside Switch:", verdict.beforeBHasItsAccount);
  await giveModel(a, b);
  await a.goTo("/");
  await a.picture("0-ready");
  await b.picture("0-ready");

  const stop = [watch(a), watch(b)];
  await switchOver("there", a, b);
  await switchOver("back", b, a);
  for (const end of stop) end();
} catch (error) {
  if (!(error instanceof SceneOver)) failure = error;
  if (failure)
    say(
      "STOPPED:",
      error instanceof Error ? (error.stack ?? error.message).slice(0, 1_500) : String(error),
    );
  for (const computer of [a, b, c])
    if (failure && computer.app) {
      await computer.picture("stopped");
      say(
        computer.name,
        "shows:",
        await computer.text().then((text) => text.slice(0, 600), String),
      );
    }
} finally {
  await web.browser?.close().catch(() => undefined);
  for (const computer of [a, b, c])
    if (computer.app) {
      writeFileSync(path.join(out, `app-${computer.letter}.log`), masked(computer.log.join("")));
      const logs = path.join(computer.folder, "data", "logs");
      for (const file of existsSync(logs) ? readdirSync(logs) : [])
        if (/\.log(\.\w+)?$/u.test(file))
          writeFileSync(
            path.join(out, `own-${computer.letter}-${file}`),
            masked(readFileSync(path.join(logs, file), "utf8").slice(-1_500_000)),
          );
      const child = computer.app.process();
      await Promise.race([computer.app.evaluate(quitApp).catch(() => undefined), pause(5_000)]);
      await Promise.race([
        new Promise<void>((resolve) =>
          child.exitCode === null ? child.once("exit", () => resolve()) : resolve(),
        ),
        pause(30_000),
      ]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  clearInterval(names);
  await Promise.race([account?.close(), pause(10_000)]);
  for (const child of children) child.kill("SIGTERM");
  await postgres.stop();
  for (const name of ["edge", "front", "model"])
    if (existsSync(path.join(root, `${name}.log`)))
      writeFileSync(
        path.join(out, `${name}.log`),
        masked(readFileSync(path.join(root, `${name}.log`), "utf8")),
      );
  if (existsSync(path.join(root, "refused.jsonl")))
    writeFileSync(
      path.join(out, "refused.jsonl"),
      masked(readFileSync(path.join(root, "refused.jsonl"), "utf8")),
    );
}
verdict.wrongPages = wrongPages();
/** How often a computer signed in at each Home, and bound that sign-in to its device. */
verdict.signIns = Object.fromEntries(
  ["A", "B"].map((letter) => {
    const file = path.join(out, `own-${letter}-personal-host.log`);
    const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
    const at = (line: string) => line.slice(11, 21);
    return [
      `Home on ${letter}`,
      {
        exchanges: lines
          .filter((line) => /"POST","path":"\/v1\/auth\/session-exchange"/u.test(line))
          .map(at),
        refused: lines
          .filter((line) => /"rpc refused"/u.test(line) && /"code":"forbidden"/u.test(line))
          .map((line) => `${at(line)} ${/"reason":("[^"]+"|null)/u.exec(line)?.[1] ?? ""}`),
      },
    ];
  }),
);
writeFileSync(path.join(out, "verdict.json"), masked(`${JSON.stringify(verdict, null, 2)}\n`));
say("VERDICT", JSON.stringify(verdict));
const good = (part: unknown) => {
  const result = part as Record<string, unknown> | undefined;
  return (
    result?.agentWentOn === "yes" &&
    result.fromThePause === "arrived and ran" &&
    result.leftComputer === "a task ran" &&
    result.sameProcess === true &&
    result.leftComputerItWas === true
  );
};
const everybodyBack = (part: unknown) => {
  const result = part as Record<string, { byItself?: boolean }> | undefined;
  return (
    ["C", "web"].every((who) => result?.[who]?.byItself === true) &&
    (result?.A?.byItself ?? result?.B?.byItself) === true
  );
};
const passed =
  process.env.SWITCH_SCENE === "hint" || process.env.SWITCH_SCENE?.startsWith("look")
    ? Object.values(checks).every(Boolean)
    : refusedScene
      ? everybodyBack(verdict.refused) && everybodyBack(verdict.ordinary)
      : good(verdict.there) && good(verdict.back);
process.exit(!failure && passed && wrongPages().length === 0 ? 0 : 1);
