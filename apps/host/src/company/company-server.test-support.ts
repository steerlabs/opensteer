import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

/** A company's server as the tests of a Home need it: people in browsers, and an operator. */
export interface TestCompanyServer {
  readonly url: string;
  /** What everybody gets: settings.json, and other files by path. */
  rules(settings: object, files?: Readonly<Record<string, string>>): Promise<void>;
  /** One secret of one person. */
  secret(email: string, name: string, value: string): Promise<void>;
  /** The person signs in at the address the Home opened and answers. Where the browser goes then. */
  visit(address: string | URL, email: string, answer?: "yes" | "no"): Promise<URL>;
  /** Ends every computer of a person. */
  end(email: string): Promise<void>;
  /** The computers of a person that have not ended. */
  live(email: string): Promise<number>;
  stop(): Promise<void>;
  start(): Promise<void>;
  /** The data as it is now; gives back what restores it, as `enterprise restore` does. */
  backup(): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const people: Readonly<Record<string, { id: string; name: string; email: string }>> = {
  "ann@acme.example": { id: "u-ann", name: "Ann Arbor", email: "ann@acme.example" },
  "bob@acme.example": { id: "u-bob", name: "Bob Berg", email: "bob@acme.example" },
};
interface Computer {
  readonly id: string;
  readonly email: string;
  /** Of the key it has now, and of the one it traded for that, until it uses the new one alone. */
  hash: string;
  traded: string | null;
  ended: boolean;
}

/**
 * The wire of `enterprise-platform/server` (branch `feat/company-v2`, `src/platform/join.ts` and
 * `check-in.ts`), in memory and with nobody to ask who the person is. It answers exactly as that
 * server does, and `company.contract.integration.test.ts` runs the same story against the real one.
 */
export async function copiedCompanyServer(): Promise<
  TestCompanyServer & {
    /** Every request that arrived, and what else may be answered to the next ones. */
    readonly seen: { readonly path: string; readonly body: Record<string, unknown> | undefined }[];
    interfere?: ((path: string, response: ServerResponse) => boolean) | undefined;
    /** After the request did its work, before the answer: a test cuts the line here. */
    answered?: ((path: string) => Promise<void> | void) | undefined;
    /** The company knows a person by another name or address now. */
    known(email: string, as: { readonly name?: string; readonly email?: string }): void;
    /** A computer of this person that joined with a key of this hash. */
    joined(email: string, hash: string): void;
    /** The codes are over: they last two minutes. */
    forget(): void;
    /** Its data as it is now; gives back what puts just that in place, with no `enterprise restore`. */
    copy(): () => void;
  }
> {
  let files: Record<string, string> = {};
  const secrets = new Map<string, Map<string, string>>();
  let computers: Computer[] = [];
  const codes = new Map<string, { email: string; challenge: string; key?: string }>();
  const directory = structuredClone(people) as Record<string, (typeof people)[string]>;
  let ruleless = false;
  let port = 0;
  let server: ReturnType<typeof createServer> | undefined;

  const revision = () => sha(JSON.stringify(Object.entries(files).sort()));
  const named = () => {
    const { accounts = {}, plugins = {} } = JSON.parse(files["settings.json"] ?? "{}") as {
      accounts?: Record<string, { secret: string }>;
      plugins?: Record<string, { accounts?: Record<string, Record<string, string>> }>;
    };
    return new Set([
      ...Object.values(accounts).map(({ secret }) => secret),
      ...Object.values(plugins).flatMap((plugin) =>
        Object.values(plugin.accounts ?? {}).flatMap((fields) => Object.values(fields)),
      ),
    ]);
  };
  const add = (email: string, hash: string): Computer => {
    const computer = { id: randomUUID(), email, hash, traded: null, ended: false };
    computers.push(computer);
    return computer;
  };
  const withKey = (hash: string) => computers.find((one) => one.hash === hash);

  function exchange(body: Record<string, unknown>): [number, unknown] {
    const code = codes.get(String(body.code));
    const challenge = createHash("sha256").update(String(body.verifier)).digest("base64url");
    if (!code || challenge !== code.challenge) return [400, { code: "invalid" }];
    const key = String(body.key);
    if (code.key === undefined) {
      if (withKey(key)) return [400, { code: "invalid" }];
      add(code.email, key);
      code.key = key;
    }
    if (code.key !== key) return [400, { code: "invalid" }];
    return [200, { person: directory[code.email], company: { name: "Acme" } }];
  }

  /** Whose turn it is, with the key that computer has from here on. */
  function holder(hash: string, newKey: string | undefined): Computer | "ended" | "unknown" {
    const computer = withKey(hash);
    if (!computer) {
      // Said again, for the answer to the first time was lost. Otherwise it is an older copy.
      const next = computers.find(({ traded }) => traded === hash);
      if (!next || next.hash !== newKey) return "unknown";
      return next.ended ? "ended" : next;
    }
    if (computer.ended) return "ended";
    if (!newKey) computer.traded = null;
    else if (newKey !== hash) Object.assign(computer, { hash: newKey, traded: hash });
    return computer;
  }

  function checkIn(hash: string | undefined, body: Record<string, unknown>): [number, unknown] {
    const computer =
      hash === undefined ? "unknown" : holder(hash, body.newKey as string | undefined);
    if (typeof computer === "string") return [401, { code: computer }];
    if (ruleless) return [503, { code: "no-rules", error: "The files don't fit together." }];
    const current = revision();
    const person = directory[computer.email];
    if (body.refused === current) return [200, { person }];
    const names = named();
    const values = Object.fromEntries(
      [...(secrets.get(computer.email) ?? [])].filter(([name]) => names.has(name)),
    );
    const version = sha(JSON.stringify(Object.entries(values).sort()));
    return [
      200,
      {
        person,
        ...(body.rules === current && !body.refused ? {} : { rules: { revision: current, files } }),
        ...(body.secrets === version ? {} : { secrets: { version, values } }),
      },
    ];
  }

  const start = async () => {
    server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        void (async () => {
          const path = `${request.method} ${request.url}`;
          const raw = Buffer.concat(chunks);
          const body = raw.length
            ? (JSON.parse(
                // The server unpacks a check-in, and nothing else.
                (path === "POST /check-in" ? gunzipSync(raw) : raw).toString(),
              ) as Record<string, unknown>)
            : undefined;
          self.seen.push({ path, body });
          if (self.interfere?.(path, response)) return;
          const key = /^Bearer (ose_[\w-]{43})$/u.exec(request.headers.authorization ?? "")?.[1];
          const hash = key && sha(key);
          let answer: [number, unknown] = [404, {}];
          if (path === "POST /join/token") answer = exchange(body!);
          if (path === "POST /check-in") answer = checkIn(hash, body!);
          if (path === "DELETE /check-in") {
            const computer = hash && withKey(hash);
            if (computer) computer.ended = true;
            answer = hash ? [200, {}] : [401, { code: "unknown" }];
          }
          await self.answered?.(path);
          response.writeHead(answer[0], { "content-type": "application/json" });
          response.end(JSON.stringify(answer[1]));
        })().catch(() => response.destroy());
      });
    });
    await new Promise<void>((resolve) => server!.listen(port, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  };
  const stop = async () => {
    const running = server;
    server = undefined;
    if (!running) return;
    running.closeAllConnections();
    await new Promise((resolve) => running.close(resolve));
  };
  const self: Awaited<ReturnType<typeof copiedCompanyServer>> = {
    get url() {
      return `http://127.0.0.1:${port}`;
    },
    seen: [],
    known: (email, as) => void (directory[email] = { ...directory[email]!, ...as }),
    joined: (email, hash) => void add(email, hash),
    forget: () => codes.clear(),
    copy: () => {
      const kept = structuredClone(computers);
      return () => void (computers = structuredClone(kept));
    },
    rules: async (settings, more = {}) => {
      ruleless = false;
      files = { ...more, "settings.json": JSON.stringify(settings) };
    },
    secret: async (email, name, value) => {
      secrets.set(email, (secrets.get(email) ?? new Map<string, string>()).set(name, value));
    },
    visit: async (address, email, answer = "yes") => {
      const asked = new URL(address).searchParams;
      const back = new URL(asked.get("return")!);
      if (answer === "yes") {
        const code = randomBytes(24).toString("base64url");
        codes.set(code, { email, challenge: asked.get("code_challenge")! });
        back.searchParams.set("code", code);
      } else back.searchParams.set("error", "declined");
      back.searchParams.set("state", asked.get("state")!);
      return back;
    },
    end: async (email) => {
      for (const computer of computers) if (computer.email === email) computer.ended = true;
    },
    live: async (email) => computers.filter((one) => one.email === email && !one.ended).length,
    start,
    stop,
    backup: async () => {
      const kept = structuredClone(computers);
      return async () => {
        await stop();
        // Nobody knows which of the live ones ended since, so none of them is known any more.
        computers = kept.filter(({ ended }) => ended);
        codes.clear();
        await start();
      };
    },
    close: stop,
  };
  await start();
  return self;
}

/** The real one, from a checkout of its repository. */
export async function realCompanyServer(repository: string): Promise<TestCompanyServer> {
  const module = (await import(pathToFileURL(join(repository, "scripts/stand-in.ts")).href)) as {
    companyServer(options: object): Promise<{
      url: string;
      owner: string;
      signIn(email: string): Promise<string>;
      act(email: string, action: string, input?: unknown): Promise<never>;
      change(files: Record<string, unknown>): Promise<unknown>;
      visit(address: string | URL, email: string, answer?: "yes" | "no"): Promise<URL>;
      start(): Promise<void>;
      stop(): Promise<void>;
      backup(): Promise<string>;
      restore(file: string): Promise<unknown>;
      close(): Promise<void>;
    }>;
  };
  const company = await module.companyServer({});
  // The server knows a person from their first sign-in on.
  for (const email of Object.keys(people)) await company.signIn(email);
  let kept: string[] = [];
  const computers = async (person: string) =>
    (
      (await company.act(company.owner, "computers.list", { person })) as {
        people: { computers: { id: string; endedAt: string | null }[] }[];
      }
    ).people
      .flatMap((one) => one.computers)
      .filter(({ endedAt }) => !endedAt);
  return {
    url: company.url,
    rules: async (settings, files = {}) => {
      // There a plugin is defined once, beside its files, and settings only say who gets it.
      const { plugins = {}, ...others } = settings as {
        plugins?: Record<string, { required?: boolean }>;
      };
      const defined = Object.entries(plugins).map(
        ([key, { required: _required, ...plugin }]) =>
          [`plugins/${key}/plugin.json`, { name: key, ...plugin }] as const,
      );
      const given = Object.entries(plugins).map(
        ([key, { required }]) => [key, required ? "required" : "optional"] as const,
      );
      const written = {
        ...others,
        ...(given.length ? { plugins: Object.fromEntries(given) } : {}),
      };
      const everyone = Object.fromEntries([
        ...defined,
        ...Object.entries({ ...files, "settings.json": written }).map(
          ([path, value]) =>
            [path.startsWith("plugins/") ? path : `everyone/${path}`, value] as const,
        ),
      ]);
      const gone = kept.filter((path) => !(path in everyone)).map((path) => [path, null]);
      await company.change({ ...Object.fromEntries(gone), ...everyone });
      kept = Object.keys(everyone);
    },
    secret: async (person, name, value) => {
      await company.act(company.owner, "secrets.set", { name, values: [{ person, value }] });
    },
    visit: (address, email, answer) => company.visit(address, email, answer),
    end: async (email) => {
      for (const { id } of await computers(email))
        await company.act(company.owner, "computers.end", { computer: id });
    },
    live: async (email) => (await computers(email)).length,
    start: () => company.start(),
    stop: () => company.stop(),
    backup: async () => {
      const file = await company.backup();
      return async () => {
        await company.restore(file);
      };
    },
    close: () => company.close(),
  };
}
