import { createId } from "@opensteer/core";
import {
  desktopHomeUiOrigin,
  desktopHostLoginHeader,
  desktopHostStreamErrorRouteUrl,
  desktopHostTransportErrorHeader,
} from "@opensteer/protocol/desktop";
import { expect, it, vi } from "vitest";
import { forwardHostRoute } from "./host-route.js";

it("forwards only the bundled app's own requests, to a /v1 path under the Deployment they name", async () => {
  const forward = vi.fn(async () => new Response("forwarded"));
  const takeStreamError = vi.fn(async () => "deployment-changed" as const);
  const id = createId("deployment");
  const requestId = "00000000-0000-4000-8000-000000000001";
  const route = (url: string, initiatorOrigin?: string) =>
    forwardHostRoute(Object.assign(new Request(url), initiatorOrigin ? { initiatorOrigin } : {}), {
      forward,
      takeStreamError,
    });

  const accepted = await route(`app://opensteer/host/${id}/v1/rpc/x?input=1`, "app://opensteer");
  expect(await accepted.text()).toBe("forwarded");
  expect(forward).toHaveBeenCalledExactlyOnceWith(id, "/v1/rpc/x?input=1", expect.any(Request));

  const streamError = await route(desktopHostStreamErrorRouteUrl(requestId), "app://opensteer");
  expect(streamError.status).toBe(204);
  expect(streamError.headers.get(desktopHostTransportErrorHeader)).toBe("deployment-changed");
  expect(takeStreamError).toHaveBeenCalledExactlyOnceWith(requestId);
  expect((await route(desktopHostStreamErrorRouteUrl(requestId), "http://evil.test")).status).toBe(
    403,
  );
  expect((await route("app://opensteer/host/error/not-a-uuid", "app://opensteer")).status).toBe(
    404,
  );

  for (const initiator of [undefined, "null", "http://app.localhost:4310", "opensteer-app://view"])
    expect((await route(`app://opensteer/host/${id}/v1/rpc/x`, initiator)).status).toBe(403);
  for (const path of ["/internal/secrets", "/v1/%252e%252e/internal", "/.well-known/opensteer"])
    expect((await route(`app://opensteer/host/${id}${path}`, "app://opensteer")).status).toBe(404);
  expect(
    (await route("app://opensteer/host/not-a-deployment/v1/x", "app://opensteer")).status,
  ).toBe(404);
  expect(forward).toHaveBeenCalledOnce();
});

it("forwards a Home's own UI's requests as the stock UI's, through its own origin only", async () => {
  const forward = vi.fn(async () => new Response("forwarded"));
  const takeStreamError = vi.fn(async () => null);
  const id = createId("deployment");
  const home = desktopHomeUiOrigin(id);
  const other = desktopHomeUiOrigin(createId("deployment"));
  const requestId = "00000000-0000-4000-8000-000000000002";
  const route = (url: string, initiatorOrigin?: string) =>
    forwardHostRoute(
      Object.assign(new Request(url), initiatorOrigin ? { initiatorOrigin } : {}),
      { forward, takeStreamError },
      (origin) => origin === home,
    );

  const accepted = await route(`${home}/host/${id}/v1/rpc/x?input=1`, home);
  expect(await accepted.text()).toBe("forwarded");
  expect(forward).toHaveBeenCalledExactlyOnceWith(id, "/v1/rpc/x?input=1", expect.any(Request));
  expect((await route(desktopHostStreamErrorRouteUrl(requestId, home), home)).status).toBe(204);
  expect(takeStreamError).toHaveBeenCalledExactlyOnceWith(requestId);
  for (const initiator of [undefined, `${home}.evil`, "app://home-ui", "app://other", other])
    expect((await route(`${home}/host/${id}/v1/rpc/x`, initiator)).status).toBe(403);
  // Never through Opensteer's own UI's route, nor another Home's.
  expect((await route(`app://opensteer/host/${id}/v1/rpc/x`, home)).status).toBe(403);
  expect(
    (await route(desktopHostStreamErrorRouteUrl(requestId, "app://opensteer"), home)).status,
  ).toBe(403);
  expect((await route(`app://elsewhere/host/${id}/v1/rpc/x`, home)).status).toBe(403);
  // Stock may not borrow a Home's UI route, a Home UI may not name another Home, and traversal escapes are refused.
  expect((await route(`${home}/host/${id}/v1/rpc/x`, "app://opensteer")).status).toBe(403);
  expect((await route(`${home}/host/${createId("deployment")}/v1/rpc/x`, home)).status).toBe(403);
  expect((await route(`${home}/host/${id}/v1/..`, home)).status).toBe(404);
  expect((await route(`${home}/host/${id}/v1/%2e%2e/internal`, home)).status).toBe(404);
  // Unadmitted Home UI is refused even on its own origin, including when no check was given.
  for (const admits of [() => false, undefined])
    expect(
      (
        await forwardHostRoute(
          Object.assign(new Request(`${home}/host/${id}/v1/rpc/x`), { initiatorOrigin: home }),
          { forward, takeStreamError },
          admits,
        )
      ).status,
    ).toBe(403);
  expect(forward).toHaveBeenCalledOnce();
});

it("sends nothing for a login main no longer names, whatever the window has heard yet", async () => {
  const forward = vi.fn(async () => new Response("forwarded"));
  const id = createId("deployment");
  let held: string | null = "login-1";
  const route = (login?: string) =>
    forwardHostRoute(
      Object.assign(
        new Request(`app://opensteer/host/${id}/v1/rpc/commands.dispatch`, {
          method: "POST",
          body: "{}",
          ...(login ? { headers: { [desktopHostLoginHeader]: login } } : {}),
        }),
        { initiatorOrigin: "app://opensteer" },
      ),
      { forward },
      undefined,
      () => held,
    );
  expect(await (await route("login-1")).text()).toBe("forwarded");
  for (const next of [null, "login-2"]) {
    held = next;
    const refused = await route("login-1");
    expect(refused.headers.get(desktopHostTransportErrorHeader)).toBe("unreachable");
  }
  expect(forward).toHaveBeenCalledOnce();
  // A window made under no login, or an older UI, names none and is the Host's own to judge.
  expect(await (await route()).text()).toBe("forwarded");
});
