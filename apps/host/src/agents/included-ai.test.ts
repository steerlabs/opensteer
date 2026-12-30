import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createId, includedAiModel, includedAiName, unreadFreeModelLine } from "@opensteer/core";
import {
  allowModel,
  includedLease,
  homeAiPolicy,
  loadHomeAiPolicy,
  dispatchRefusal,
  managesIncluded,
  availableIncluded,
  withoutFreeModels,
} from "./included-ai.js";

it("holds the managed computer closed before consent and after expiry", () => {
  expect(includedLease(undefined)).toBeUndefined();
  for (const lease of ["waiting", "ended", "bad"]) {
    const policy = includedLease(lease);
    expect(policy?.grant).toBeUndefined();
    expect(allowModel(policy, "hy4-flash-free", false)).toBe(false);
    expect(allowModel(policy, "big-pickle", false)).toBe(false);
    expect(allowModel(policy, "new-zero-cost", false, unreadFreeModelLine)).toBe(false);
    expect(allowModel(policy, "claude-haiku-5-5", true)).toBe(false);
    expect(allowModel(policy, "claude-haiku-5-5", false)).toBe(true);
  }
  expect(allowModel(undefined, "hy4-flash-free", false)).toBe(true);
  expect(allowModel(undefined, "claude-haiku-5-5", true)).toBe(false);
});

it("distinguishes an unreadable grant from a deliberate wait for agreement", () => {
  for (const reply of ["", "bad", "{}", "null", '{"token":"broken"}']) {
    const policy = includedLease(reply);
    expect(policy).toEqual({ ended: true, ownKeyOnly: true });
    expect(managesIncluded(policy)).toBe(false);
  }
  expect(includedLease("waiting")).toEqual({});
  expect(includedLease("ended")).toEqual({ ended: true });
  expect(includedLease(undefined)).toBeUndefined();
});

it("waits for an unknown computer without replacing its saved models or restricting any other computer", () => {
  const main = createId("environment");
  const other = createId("environment");
  const harnessInstanceId = createId("harnessInstance");
  const catalog = {
    harnessInstanceId,
    status: "ready",
    updateRequiredModels: [],
    models: [{ modelId: "hy4-flash-free", providerId: "opencode" }],
  } as const;
  for (const lease of [undefined, "key-only", "bad"]) {
    const home = homeAiPolicy(main, true);
    expect(home.pending()).toBe(true);
    expect(home.pending(main)).toBe(true);
    expect(home.pending(other)).toBe(false);
    expect(home.policyFor(main)).toBeUndefined();
    expect(home.filter(other, catalog as never)).toBe(catalog);
    expect(home.filter(main, catalog as never)).toBeUndefined();
    expect(home.receive(lease)).toEqual({ changed: true, refresh: [harnessInstanceId] });
    expect(home.pending()).toBe(false);
    if (lease === undefined) {
      expect(home.filter(main, catalog as never)).toBe(catalog);
      expect(home.receive(undefined)).toEqual({ changed: false, refresh: [] });
    } else {
      expect(home.policyFor(main)?.ownKeyOnly).toBe(true);
      expect(home.filter(main, catalog as never)).toMatchObject({ status: "unavailable" });
      expect(home.receive(undefined).refresh).toEqual([harnessInstanceId]);
    }
  }
  const local = homeAiPolicy(main, false);
  expect(local.pending()).toBe(false);
  expect(local.filter(main, catalog as never)).toBe(catalog);
});

it("revisits personal catalogs with free models when a Home becomes a guest", () => {
  const main = createId("environment");
  const freeAccount = createId("harnessInstance");
  const paidAccount = createId("harnessInstance");
  const freeCatalog = {
    harnessInstanceId: freeAccount,
    status: "ready",
    updateRequiredModels: [],
    models: [{ modelId: "hy4-flash-free", providerId: "opencode" }],
  } as const;
  const paidCatalog = {
    harnessInstanceId: paidAccount,
    status: "ready",
    updateRequiredModels: [],
    models: [{ modelId: "claude-haiku-5-5", providerId: "anthropic" }],
  } as const;
  const home = homeAiPolicy(main, true, "personal");
  expect(home.filter(main, freeCatalog as never)).toBe(freeCatalog);
  expect(home.filter(main, paidCatalog as never)).toBe(paidCatalog);
  // Steady personal renewal does not reinspect and keeps tracking the free-model account.
  expect(home.receive(undefined)).toEqual({ changed: false, refresh: [] });
  // Becoming a guest triggers reinspection of the account that stored free models.
  expect(home.receive("key-only")).toEqual({ changed: true, refresh: [freeAccount] });
  expect(home.filter(main, freeCatalog as never)).toMatchObject({ status: "unavailable" });
  // Steady guest renewal does not reinspect, while switching back to personal does.
  expect(home.receive("key-only")).toEqual({ changed: false, refresh: [] });
  expect(home.receive(undefined)).toEqual({ changed: true, refresh: [freeAccount] });
  // Once an account no longer offers free models, it is dropped from revisit.
  expect(home.filter(main, { ...paidCatalog, harnessInstanceId: freeAccount } as never)).toEqual({
    ...paidCatalog,
    harnessInstanceId: freeAccount,
  });
  expect(home.receive("key-only")).toEqual({ changed: true, refresh: [] });
});

it("keeps revisit tracking across transient non-ready catalogs on both personal and guest Homes", () => {
  const main = createId("environment");
  const freeAccount = createId("harnessInstance");
  const freeCatalog = {
    harnessInstanceId: freeAccount,
    status: "ready",
    updateRequiredModels: [],
    models: [{ modelId: "hy4-flash-free", providerId: "opencode" }],
  } as const;
  const transientError = {
    harnessInstanceId: freeAccount,
    status: "error",
    detail: "temporary probe failure",
    models: [],
  } as const;
  const transientUnavailable = {
    harnessInstanceId: freeAccount,
    status: "unavailable",
    detail: "temporary outage",
    models: [],
  } as const;

  const personal = homeAiPolicy(main, true, "personal");
  expect(personal.filter(main, freeCatalog as never)).toBe(freeCatalog);
  expect(personal.filter(main, transientError as never)).toBe(transientError);
  expect(personal.filter(main, transientUnavailable as never)).toBe(transientUnavailable);
  expect(personal.receive("key-only")).toEqual({ changed: true, refresh: [freeAccount] });

  const guest = homeAiPolicy(main, true, "guest");
  expect(guest.filter(main, freeCatalog as never)).toMatchObject({ status: "unavailable" });
  expect(guest.filter(main, transientError as never)).toBe(transientError);
  expect(guest.receive(undefined)).toEqual({ changed: true, refresh: [freeAccount] });
});

it("remembers only guest status for this Home and computer, never a grant", async () => {
  const main = createId("environment");
  const dataDirectory = await mkdtemp(join(tmpdir(), "home-policy-"));
  onTestFinished(() => rm(dataDirectory, { recursive: true, force: true }));
  const place = { dataDirectory, deploymentId: createId("deployment"), computerId: "fixture" };
  const open = () => loadHomeAiPolicy(main, place);
  const first = await open();
  expect(first.pending()).toBe(true);
  await first.beforeLease("key-only");
  expect(first.policyFor(main)?.ownKeyOnly).toBe(true);
  first.receive("waiting");
  const again = await open();
  expect(again.pending()).toBe(false);
  expect(again.policyFor(main)).toEqual({ ownKeyOnly: true, ended: true });
  const now = Math.floor(Date.now() / 1000);
  const grant = JSON.stringify({
    name: includedAiName,
    model: includedAiModel,
    origin: "https://10.0.0.1:4000",
    ca: "-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----\n",
    token: `ia1.cc_00000000-0000-4000-8000-000000000001.${now}.${now + 600}.${"a".repeat(43)}`,
  });
  await again.beforeLease(grant);
  expect(availableIncluded(again.policyFor(main))).toBe(true);
  expect(again.receive(grant)).toEqual({ changed: true, refresh: [] });
  expect(await readFile(join(dataDirectory, "home-ai-policy"), "utf8")).toBe(
    JSON.stringify([place.deploymentId, place.computerId, "guest"]),
  );
  // A subsequent ended answer revokes the active grant before commit and still reports the change.
  await again.beforeLease("ended");
  expect(availableIncluded(again.policyFor(main))).toBe(false);
  expect(again.policyFor(main)).toEqual({ ended: true });
  expect(again.receive("ended")).toEqual({ changed: true, refresh: [] });
  expect((await loadHomeAiPolicy(main, { ...place, computerId: "another" })).pending()).toBe(true);
  expect(
    (await loadHomeAiPolicy(main, { ...place, deploymentId: createId("deployment") })).pending(),
  ).toBe(true);
  await again.beforeLease(undefined);
  again.receive(undefined);
  const personal = await open();
  expect(personal.pending()).toBe(false);
  expect(personal.policyFor(main)).toBeUndefined();
  const file = join(dataDirectory, "home-ai-policy");
  expect(await readFile(file, "utf8")).toBe(
    JSON.stringify([place.deploymentId, place.computerId, "personal"]),
  );
  await writeFile(file, "broken");
  expect((await open()).pending()).toBe(true);
});

it("offers only personal models without a relay, even after a free choice was saved", () => {
  const policy = includedLease("key-only");
  expect(policy?.ownKeyOnly).toBe(true);
  expect(managesIncluded(policy)).toBe(false);
  expect(availableIncluded(policy)).toBe(false);
  const free = { modelId: "hy4.1-flash-free", providerId: "opencode" };
  const alias = { ...free, modelId: "alias", nativeModelId: free.modelId };
  const own = { modelId: "personal", providerId: "anthropic" };
  const account = { config: {}, driverKind: "opencode" };
  expect(dispatchRefusal(policy, account, free, free)).toBeTruthy();
  expect(dispatchRefusal(policy, account, alias, alias)).toBeTruthy();
  expect(dispatchRefusal(policy, account, own, own)).toBeUndefined();
  expect(dispatchRefusal(undefined, account, free, free)).toBeUndefined();
  const catalog = {
    status: "ready",
    models: [free, alias],
    defaultAlias: free,
    lightModel: free,
    updateRequiredModels: [free],
  };
  expect(withoutFreeModels(catalog as never)).toMatchObject({ status: "unavailable", models: [] });
  const mixed = withoutFreeModels({ ...catalog, models: [free, alias, own] } as never);
  expect(mixed).toMatchObject({ status: "ready", models: [own], updateRequiredModels: [] });
  expect(mixed).not.toHaveProperty("defaultAlias");
  expect(mixed).not.toHaveProperty("lightModel");
});

it("allows a current grant for only one model, only on its own account", () => {
  const policy = { grant: "fixture", expires: Date.now() + 60000 };
  expect(allowModel(policy, "claude-haiku-5-5", true)).toBe(true);
  expect(allowModel(policy, "another", true)).toBe(false);
  const account = { config: { includedAi: true }, driverKind: "pi" };
  const selection = { modelId: "claude-haiku-5-5", providerId: "opensteer-included" };
  expect(dispatchRefusal(policy, account, selection, selection)).toBeUndefined();
  expect(dispatchRefusal(includedLease("ended"), account, selection, selection)).toMatch(
    /ended.*plan or add an API key/,
  );
  for (const lease of ["key-only", "unreadable"]) {
    expect(dispatchRefusal(includedLease(lease), account, selection, selection)).toBe(
      "Included AI is unavailable. Sign in with your plan or add an API key in Settings → AI.",
    );
  }
  expect(dispatchRefusal(includedLease("waiting"), account, selection, selection)).toMatch(
    /Waiting.*plan or add an API key/,
  );
  expect(
    dispatchRefusal(policy, account, selection, { ...selection, nativeModelId: "wrong" }),
  ).toBeTruthy();
  expect(dispatchRefusal(policy, { ...account, config: {} }, selection, selection)).toBeTruthy();
  const pi = { config: {}, driverKind: "opencode" };
  const unknown = { modelId: "something", providerId: "opencode" };
  expect(dispatchRefusal(policy, pi, unknown)).toBeTruthy();
  expect(
    dispatchRefusal(policy, pi, unknown, { ...unknown, description: unreadFreeModelLine }),
  ).toBeTruthy();
  expect(
    dispatchRefusal(policy, pi, unknown, { ...unknown, nativeModelId: "big-pickle" }),
  ).toBeTruthy();
  expect(managesIncluded(includedLease("ended"))).toBe(false);
  expect(managesIncluded(undefined)).toBe(false);
  expect(managesIncluded(includedLease("waiting"))).toBe(true);
  expect(availableIncluded(includedLease("ended"))).toBe(false);
  expect(availableIncluded(policy)).toBe(true);
  expect(allowModel({ ...policy, expires: 1 }, "claude-haiku-5-5", true)).toBe(false);
});
