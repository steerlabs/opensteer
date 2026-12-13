import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import type {
  AccountOwner,
  AccountRef,
  TelemetryBatch,
} from "@opensteer/plugin-framework/contract";
import { networkRefusalHeader, networkRefusalStatus } from "apps/contracts";
import {
  credentialFetch,
  pluginCredential,
  pluginCredentialKey,
  rejectedCredential,
} from "../credentials/credential-handles.ts";
import {
  callbacks,
  wakeControl,
  type WakeRequest,
  type WakeAnswer,
  type Callback,
  type CallbackInput,
  type CallbackOutput,
  type Stamp,
} from "../protocol.ts";
import type { Env } from "./env.ts";
import { checkedTelemetry } from "./report.ts";

export class HomeRefusal extends Error {
  constructor(readonly status: number) {
    super("Home refused the plugin callback");
  }
}

export function home(env: Env, path: "/wake", body: WakeRequest): Promise<WakeAnswer>;
export function home<R extends Callback>(
  env: Env,
  path: R,
  body: CallbackInput<R>,
): Promise<CallbackOutput<R>>;
export async function home(
  env: Env,
  path: Callback | "/wake",
  body: CallbackInput<Callback> | WakeRequest,
) {
  const { input, output } = path === "/wake" ? wakeControl : callbacks[path];
  const request = input.safeParse(body);
  if (!request.success) throw new Error("Invalid capability arguments");
  const response = await env.HOME.fetch("http://home" + path, {
    method: "POST",
    headers: { authorization: "Bearer " + env.HOME_TOKEN, "content-type": "application/json" },
    redirect: "manual",
    body: JSON.stringify(request.data),
  });
  if (!response.ok) throw new HomeRefusal(response.status);
  const answer = output.safeParse(await response.json());
  // A schema error can quote a credential returned by the Home.
  if (!answer.success) throw new Error("Invalid Home response");
  return answer.data;
}

export interface Call {
  env: Env;
  stamp: Stamp;
  caller: string | null;
  live: () => void;
  signal: AbortSignal;
  track: <T>(work: Promise<T>) => Promise<T>;
}

function callback<R extends Callback>(call: Call, path: R, body: CallbackInput<R>) {
  call.live();
  return call.track(home(call.env, path, body));
}

export class Accounts extends RpcTarget {
  readonly #call: Call;
  constructor(call: Call) {
    super();
    this.#call = call;
  }
  // Ignore the plugin's claimed caller and invocation, including on a direct RPC call.
  async token(account: AccountRef) {
    const { env, stamp, caller, live } = this.#call;
    const answer = await callback(this.#call, "/capabilities/accounts/token", {
      ...stamp,
      account,
      use: { caller, invocation: stamp.invocation },
    });
    if (!answer.ok) return answer;
    live();
    try {
      const value = await pluginCredential(
        await pluginCredentialKey(env.CREDENTIAL_SECRET),
        { app: stamp.plugin, invocation: stamp.invocation },
        answer.value,
      );
      live();
      return { ok: true, value };
    } catch {
      // The seal's input includes every resolved field. Never return decoder errors to plugin code.
      throw new Error("Unable to seal the linked credential");
    }
  }
  list(name: string, owner: AccountOwner) {
    const { stamp } = this.#call;
    return callback(this.#call, "/capabilities/accounts/list", { ...stamp, name, owner });
  }
  owners(name: string) {
    const { stamp } = this.#call;
    return callback(this.#call, "/capabilities/accounts/owners", { ...stamp, name });
  }
  async rejected(account: AccountRef, token: string) {
    const { env, stamp } = this.#call;
    const rejection = await rejectedCredential(
      await pluginCredentialKey(env.CREDENTIAL_SECRET),
      { app: stamp.plugin, invocation: stamp.invocation },
      token,
    );
    if (
      !rejection ||
      (account.accountId !== undefined && account.accountId !== rejection.accountId)
    )
      return { ok: false, error: { reason: "NotLinked", message: "Invalid credential handle." } };
    return callback(this.#call, "/capabilities/accounts/rejected", {
      ...stamp,
      account,
      ...rejection,
    });
  }
}
export class Settings extends RpcTarget {
  readonly #call: Call;
  constructor(call: Call) {
    super();
    this.#call = call;
  }
  read() {
    const { stamp } = this.#call;
    return callback(this.#call, "/capabilities/settings/read", stamp);
  }
}
export class Telemetry extends RpcTarget {
  readonly #call: Call;
  constructor(call: Call) {
    super();
    this.#call = call;
  }
  async export(batch: TelemetryBatch) {
    const { stamp } = this.#call;
    await callback(this.#call, "/capabilities/telemetry/export", {
      ...stamp,
      batch: checkedTelemetry(batch),
    });
  }
}
export class Pages extends RpcTarget {
  readonly #call: Call;
  constructor(call: Call) {
    super();
    this.#call = call;
  }
  async changed() {
    const { stamp } = this.#call;
    await callback(this.#call, "/capabilities/pages/changed", stamp);
  }
}

export interface Binding {
  plugin: string;
  key: string;
}
export class Capabilities extends WorkerEntrypoint<Env, Binding> {
  open(name: "accounts" | "settings" | "telemetry" | "files" | "pages") {
    const { plugin, key } = this.ctx.props;
    return this.env.PLUGINS.get(this.env.PLUGINS.idFromName(plugin)).capability(key, name);
  }
}

/**
 * Every request plugin code makes. It carries only what plugin code wrote, never the Home's
 * cookies or tokens. `PUBLIC_FETCH` connects only to public addresses, which workerd checks after
 * resolving the name, so a Home on loopback or a private network is out of reach. A Home with a
 * public address is reached as any anonymous client on the internet reaches it.
 */
export class Outbound extends WorkerEntrypoint<Env, { plugin: string }> {
  override async fetch(request: Request) {
    const url = new URL(request.url);
    if (!["https:", "http:"].includes(url.protocol))
      return new Response("Destination refused", { status: 403 });
    const { plugin } = this.ctx.props;
    const response = await credentialFetch(request, {
      app: plugin,
      key: await pluginCredentialKey(this.env.CREDENTIAL_SECRET),
      // A handle is sealed for the invocation that obtained it; see PluginHost.live.
      live: (invocation) =>
        this.env.PLUGINS.get(this.env.PLUGINS.idFromName(plugin)).live(invocation),
      egress: {
        refusePrivateAddresses: true,
        requireSecureCredentials: true,
        selfOrigin: undefined,
      },
      send: (sent) => this.env.PUBLIC_FETCH.fetch(sent),
    });
    if (response.status === networkRefusalStatus && response.headers.has(networkRefusalHeader))
      return new Response(response.body, {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    return response;
  }
}
