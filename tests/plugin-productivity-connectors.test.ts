import { createAppHandler, hostContext } from "apps/host";
import { Schema } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import {
  HostedOAuthProviderRegistrySchema,
  registryOAuthConfig,
  requiresExplicitOAuthProviderSelection,
} from "../apps/control-plane/src/auth/hosted-oauth-provider-registry.ts";
import registry from "../deploy/account/oauth-providers.json" with { type: "json" };
import dropbox from "../experiments/productivity-connectors/dropbox-files/index.ts";
import zoom from "../experiments/productivity-connectors/zoom-meetings/index.ts";
import {
  DeclaredRequirements,
  type HostRequest,
} from "../packages/plugin-engine/apps/src/contracts/host.ts";
import type { JsonObject } from "../packages/plugin-engine/apps/src/contracts/schema.ts";

const accountId = "acc_fixture";

async function bind(app: unknown, name: "dropbox" | "zoom") {
  const handler = createAppHandler(app);
  const dispatch = async (command: HostRequest, context = hostContext({ app: {} })) => {
    const response = await handler(
      new Request("https://fixture.invalid", { method: "POST", body: JSON.stringify(command) }),
      context,
    );
    return response.json();
  };
  const requirements = await dispatch({ operation: "requirements" });
  const { accounts } = Schema.decodeUnknownSync(DeclaredRequirements)(requirements.value);
  const provider = accounts.user[name]!.definition;
  const fields = { access_token: "fixture-access-token" };
  const user = { [name]: [{ id: accountId, provider, method: "oauth", fields }] };
  return {
    provider,
    call(tool: string, input: JsonObject, approve = false) {
      const args = { accountId, input };
      const context = hostContext({ user, app: {} });
      return dispatch(
        { operation: "call", tool, input: args },
        approve ? { ...context, approval: { tool, input: args } } : context,
      );
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

test.each([
  ["dropbox", "dropbox-files", dropbox],
  ["zoom", "zoom-meetings", zoom],
] as const)(
  "the %s connector deliberately binds the narrow hosted OAuth profile",
  async (name, id, app) => {
    const [profile] = HostedOAuthProviderRegistrySchema.parse([
      {
        ...registry.find(({ provider }) => provider === id),
        clientId: "fixture-client",
        clientSecret: "fixture-secret",
      },
    ]);
    const { provider } = await bind(app, name);
    expect(provider.hosts).toEqual(profile!.placement!.hosts);
    expect(provider.auth.oauth).toMatchObject({
      managedProvider: id,
      authorizationUrl: profile!.oauth.authorizationUrl,
      tokenUrl: profile!.oauth.tokenUrl,
      revocationUrl: profile!.oauth.revocation!.url,
      scopes: profile!.allowedScopes,
    });
    expect(requiresExplicitOAuthProviderSelection(id)).toBe(true);
    expect(() => registryOAuthConfig(profile!, [])).toThrow();
    expect(() => registryOAuthConfig(profile!, ["unrelated.write"])).toThrow();
  },
);

test("Dropbox reads a selected text file without exposing credentials or changing data", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response("test file"));
  vi.stubGlobal("fetch", fetch);
  const app = await bind(dropbox, "dropbox");
  const path = "/café.txt";
  expect(await app.call("read_text_file", { path })).toEqual({
    ok: true,
    value: { text: "test file" },
  });
  const [url, request] = fetch.mock.calls[0]!;
  expect(String(url)).toBe("https://content.dropboxapi.com/2/files/download");
  expect(request).toMatchObject({ method: "POST", redirect: "manual" });
  const headers = new Headers(request?.headers);
  expect(headers.get("authorization")).toBe("Bearer fixture-access-token");
  expect(headers.get("range")).toBe("bytes=0-32768");
  expect(headers.get("Dropbox-API-Arg")).toBe('{"path":"/caf\\u00e9.txt"}');
});

test("Zoom only schedules after app approval and returns an attendee link", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
    Response.json({
      id: 123,
      topic: "Test meeting",
      join_url: "https://zoom.example/j/123",
      start_url: "https://zoom.example/s/123?secret=fixture-host-credential",
    }),
  );
  vi.stubGlobal("fetch", fetch);
  const app = await bind(zoom, "zoom");
  const input = { topic: "Test meeting", start: "2030-01-02T03:04:05Z", duration: 30 };
  expect(await app.call("create_meeting", input)).toMatchObject({
    ok: false,
    error: { _tag: "HostToolApprovalRequired" },
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(await app.call("create_meeting", input, true)).toEqual({
    ok: true,
    value: { id: 123, topic: "Test meeting", join_url: "https://zoom.example/j/123" },
  });
  expect(fetch).toHaveBeenCalledOnce();
  const [url, request] = fetch.mock.calls[0]!;
  expect(String(url)).toBe("https://api.zoom.us/v2/users/me/meetings");
  expect(request).toMatchObject({ method: "POST", redirect: "manual" });
});
