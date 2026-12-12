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
  type Callback,
  type CallbackInput,
  type CallbackOutput,
  type Stamp,
} from "../protocol.ts";
import type { Env } from "./env.ts";
import { checkedTelemetry } from "./report.ts";

export async function home<R extends Callback>(
  env: Env,
  path: R,
  body: CallbackInput<R>,
): Promise<CallbackOutput<R>> {
  const { input, output } = callbacks[path];
  const request = input.safeParse(body);
  if (!request.success) throw new Error("Invalid capability arguments");
  const response = await env.HOME.fetch("http://home" + path, {
    method: "POST",
    headers: { authorization: "Bearer " + env.HOME_TOKEN, "content-type": "application/json" },
    redirect: "manual",
    body: JSON.stringify(request.data),
  });
  if (!response.ok) throw new Error("Home refused the plugin callback");
  const answer = output.safeParse(await response.json());
  // A schema error can quote a credential returned by the Home.
  if (!answer.success) throw new Error("Invalid Home response");
  return answer.data as CallbackOutput<R>;
}

export interface Call {
  env: Env;
  stamp: Stamp;
  caller: string | null;
  live: () => void;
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
    live();
    const answer = await home(env, "/capabilities/accounts/token", {
      ...stamp,
      account,
      use: { caller, invocation: stamp.invocation },
    });
    if (!answer.ok) return answer;
    live();
    try {
      const value = await pluginCredential(
        await pluginCredentialKey(env.CREDENTIAL_SECRET),
        stamp.plugin,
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
    const { env, stamp, live } = this.#call;
    live();
    return home(env, "/capabilities/accounts/list", { ...stamp, name, owner });
  }
  owners(name: string) {
    const { env, stamp, live } = this.#call;
    live();
    return home(env, "/capabilities/accounts/owners", { ...stamp, name });
  }
  async rejected(account: AccountRef, token: string) {
    const { env, stamp, live } = this.#call;
    const rejection = await rejectedCredential(
      await pluginCredentialKey(env.CREDENTIAL_SECRET),
      stamp.plugin,
      token,
    );
    if (
      !rejection ||
      (account.accountId !== undefined && account.accountId !== rejection.accountId)
    )
      return { ok: false, error: { reason: "NotLinked", message: "Invalid credential handle." } };
    live();
    return home(env, "/capabilities/accounts/rejected", { ...stamp, account, ...rejection });
  }
}
export class Settings extends RpcTarget {
  readonly #call: Call;
  constructor(call: Call) {
    super();
    this.#call = call;
  }
  read() {
    const { env, stamp, live } = this.#call;
    live();
    return home(env, "/capabilities/settings/read", stamp);
  }
}
export class Telemetry extends RpcTarget {
  readonly #call: Call;
  constructor(call: Call) {
    super();
    this.#call = call;
  }
  async export(batch: TelemetryBatch) {
    const { env, stamp, live } = this.#call;
    live();
    await home(env, "/capabilities/telemetry/export", { ...stamp, batch: checkedTelemetry(batch) });
  }
}
export class Pages extends RpcTarget {
  readonly #call: Call;
  constructor(call: Call) {
    super();
    this.#call = call;
  }
  async changed() {
    const { env, stamp, live } = this.#call;
    live();
    await home(env, "/capabilities/pages/changed", stamp);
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

export class Outbound extends WorkerEntrypoint<Env, { plugin: string }> {
  override async fetch(request: Request) {
    const url = new URL(request.url);
    if (!["https:", "http:"].includes(url.protocol) || url.origin === this.env.SELF_ORIGIN)
      return new Response("Destination refused", { status: 403 });
    const response = await credentialFetch(request, {
      app: this.ctx.props.plugin,
      key: await pluginCredentialKey(this.env.CREDENTIAL_SECRET),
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
