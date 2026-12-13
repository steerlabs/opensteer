import { request } from "node:http";
import { connect } from "node:net";
import type { CredentialGrant } from "@opensteer/plugin-host/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startHostCapabilityServer, type HostCapabilityServer } from "./host-capabilities.js";
import { issueInvocation, memoryCapabilities } from "./host-capabilities.test-support.js";
import { HostGrants } from "./host-grants.js";

const build = "a".repeat(64);
const other = "b".repeat(64);
const token = "home-token";

function grant(accountId: string): CredentialGrant {
  return {
    accountId,
    generation: 1,
    label: accountId,
    method: "key",
    provider: "Bank",
    fields: { api_key: `secret-${accountId}` },
    primary: "api_key",
    hosts: ["api.bank.example"],
  };
}

let server: HostCapabilityServer;
let grants: HostGrants;
let memory: ReturnType<typeof memoryCapabilities>;
const errors: unknown[] = [];

beforeEach(async () => {
  grants = new HostGrants();
  memory = memoryCapabilities();
  for (const id of ["acc_mine", "acc_theirs"]) memory.grants.set(id, grant(id));
  errors.length = 0;
  server = await startHostCapabilityServer({
    token,
    invocations: grants,
    handlers: memory.handlers,
    onError: (_path, error) => errors.push(error),
  });
});
afterEach(() => server.close());

function call(path: string, body: unknown, bearer = token, method = "POST") {
  return fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
}

const issue = (caller: string | null = "u1", links = ["acc_mine"]) =>
  issueInvocation(grants, { caller, plugin: "bank", build, links });

describe("the capability server", () => {
  it("answers a call stamped with a live invocation, handing the handler that invocation", async () => {
    const { invocation } = issue();
    const response = await call("/capabilities/settings/read", {
      plugin: "bank",
      build,
      invocation: invocation.id,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      value: { values: {}, version: "1", url: null },
    });
    expect(memory.calls).toEqual([
      expect.objectContaining({ path: "/capabilities/settings/read", invocation }),
    ]);
  });

  it("refuses a missing or wrong bearer before reading the call", async () => {
    const { invocation } = issue();
    const body = { plugin: "bank", build, invocation: invocation.id };
    expect((await call("/capabilities/settings/read", body, "wrong")).status).toBe(401);
    expect((await call("/capabilities/settings/read", body, "")).status).toBe(401);
    expect(memory.calls).toEqual([]);
  });

  it("refuses unknown routes, other methods and malformed calls", async () => {
    const { invocation } = issue();
    const body = { plugin: "bank", build, invocation: invocation.id };
    expect((await call("/capabilities/unknown", body)).status).toBe(404);
    expect((await call("/__proto__", body)).status).toBe(404);
    expect((await call("/capabilities/settings/read", body, token, "GET")).status).toBe(405);
    expect((await call("/capabilities/settings/read", { plugin: "bank" })).status).toBe(400);
    const raw = await fetch(`http://127.0.0.1:${server.port}/capabilities/settings/read`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: "{not json",
    });
    expect(raw.status).toBe(400);
    expect(memory.calls).toEqual([]);
  });

  it("refuses a call naming an unknown, released or mismatched invocation", async () => {
    const issued = issue();
    const id = issued.invocation.id;
    const read = (stamp: object) => call("/capabilities/settings/read", stamp);
    expect((await read({ plugin: "bank", build, invocation: "never-issued" })).status).toBe(403);
    expect((await read({ plugin: "other", build, invocation: id })).status).toBe(403);
    expect((await read({ plugin: "bank", build: other, invocation: id })).status).toBe(403);
    expect((await read({ plugin: "bank", build, invocation: id })).status).toBe(200);
    issued.release();
    issued.release();
    expect((await read({ plugin: "bank", build, invocation: id })).status).toBe(403);
    expect(memory.calls).toHaveLength(1);
  });

  it("refuses a token request whose use does not match its invocation", async () => {
    const { invocation } = issue("u1");
    const token = (use: { caller: string | null; invocation: string }) =>
      call("/capabilities/accounts/token", {
        plugin: "bank",
        build,
        invocation: invocation.id,
        account: { name: "bank", owner: { kind: "user", userId: "u1" } },
        use,
      });
    expect((await token({ caller: "u2", invocation: invocation.id })).status).toBe(403);
    expect((await token({ caller: null, invocation: invocation.id })).status).toBe(403);
    expect((await token({ caller: "u1", invocation: "another" })).status).toBe(403);
    const ok = await token({ caller: "u1", invocation: invocation.id });
    expect(ok.headers.get("connection")).toBe("close");
    expect(await ok.json()).toEqual({ ok: true, value: grant("acc_mine") });
  });

  it("never hands out an account outside the invocation's links, whatever the plugin or a handler names", async () => {
    const { invocation } = issue("u1", ["acc_mine"]);
    const stamp = { plugin: "bank", build, invocation: invocation.id };
    const use = { caller: "u1", invocation: invocation.id };
    const owner = { kind: "user", userId: "u2" };
    const asked = await call("/capabilities/accounts/token", {
      ...stamp,
      account: { name: "bank", owner, accountId: "acc_theirs" },
      use,
    });
    expect(await asked.json()).toEqual({
      ok: false,
      error: { reason: "NotLinked", message: expect.any(String) },
    });
    // The handler is never asked for it.
    expect(memory.calls.filter((c) => c.path === "/capabilities/accounts/token")).toEqual([]);

    // A handler that answers with another account's grant is overruled.
    memory.handlers["/capabilities/accounts/token"] = async () => ({
      ok: true,
      value: grant("acc_theirs"),
    });
    const overruled = await call("/capabilities/accounts/token", {
      ...stamp,
      account: { name: "bank", owner: { kind: "user", userId: "u1" } },
      use,
    });
    expect(await overruled.json()).toMatchObject({ ok: false, error: { reason: "NotLinked" } });

    const listed = await call("/capabilities/accounts/list", {
      ...stamp,
      name: "bank",
      owner,
    });
    expect(await listed.json()).toEqual({
      ok: true,
      value: { accounts: [{ accountId: "acc_mine", label: "acc_mine" }], url: null },
    });

    const rejected = await call("/capabilities/accounts/rejected", {
      ...stamp,
      account: { name: "bank", owner },
      accountId: "acc_theirs",
      generation: 1,
    });
    expect(await rejected.json()).toMatchObject({ ok: false, error: { reason: "NotLinked" } });
  });

  it("answers a reason, never the handler's error, when a handler fails", async () => {
    const { invocation } = issue();
    memory.handlers["/report"] = async () => {
      throw new Error("database password is hunter2");
    };
    const response = await call("/report", {
      plugin: "bank",
      build,
      invocation: invocation.id,
      source: "call",
      report: {
        nextWakeAt: null,
        pagesChanged: false,
        status: { failure: null, build, parked: [] },
        batch: null,
      },
    });
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain("hunter2");
    expect(errors).toEqual([expect.objectContaining({ message: "database password is hunter2" })]);
  });

  it("refuses an oversized body as soon as its length is declared", async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const outgoing = request(
        {
          host: "127.0.0.1",
          port: server.port,
          path: "/capabilities/settings/read",
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-length": 9 * 1024 * 1024 },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
          outgoing.destroy();
        },
      );
      outgoing.once("error", reject);
      outgoing.flushHeaders();
    });
    expect(status).toBe(413);
    expect(memory.calls).toEqual([]);
  });

  it("binds IPv4 loopback alone: the same port at another local address is refused", async () => {
    const outcome = await new Promise<string>((resolve) => {
      const socket = connect({ host: "::1", port: server.port });
      socket.once("connect", () => {
        socket.destroy();
        resolve("connected");
      });
      socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
    });
    expect(outcome).not.toBe("connected");
  });
});

describe("HostGrants", () => {
  it("resolves an invocation only while it is live, for the plugin and build it was issued", () => {
    const grants = new HostGrants();
    const first = issueInvocation(grants, { caller: null, plugin: "p", build, links: [] });
    const stamp = { plugin: "p", build, invocation: first.invocation.id };
    expect(grants.resolve(stamp)).toBe(first.invocation);
    expect(grants.resolve({ ...stamp, plugin: "q" })).toBeUndefined();
    expect(grants.resolve({ ...stamp, build: other })).toBeUndefined();
    const second = issueInvocation(grants, { caller: null, plugin: "p", build, links: [] });
    first.release();
    expect(grants.resolve(stamp)).toBeUndefined();
    // Releasing the first handle again does not end another invocation.
    first.release();
    expect(grants.resolve({ plugin: "p", build, invocation: second.invocation.id })).toBe(
      second.invocation,
    );
  });

  it("copies the links it was given", () => {
    const links = ["acc_1"];
    const { invocation } = issueInvocation(new HostGrants(), {
      caller: "u",
      plugin: "p",
      build,
      links,
    });
    links.push("acc_2");
    expect(invocation.links).toEqual(["acc_1"]);
  });
});
