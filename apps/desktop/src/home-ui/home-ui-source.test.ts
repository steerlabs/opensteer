import { createId, type DeploymentId } from "@opensteer/core";
import { expect, it, vi } from "vitest";
import { forwardedHomeUiSource, HomeUiSourceError } from "./home-ui-source.js";

const buildId = "uib_00000000-0000-4000-8000-000000000001";
const sha = "a".repeat(64);

it("reads the owner API through the typed client and a build's files by their routes", async () => {
  const deploymentId = createId("deployment") as DeploymentId;
  const forward = vi.fn(
    async (
      _id: DeploymentId,
      path: string,
      request: Request,
      _options?: { readonly anyHome?: boolean },
    ) => {
      expect(request.headers.get("x-opensteer-desktop-request")).toMatch(/^[0-9a-f-]{36}$/u);
      if (path.startsWith("/v1/rpc/ui.get"))
        return Response.json({
          ok: true,
          data: {
            sourceRevision: "0123456789abcdef0123456789abcdef01234567",
            hostApiVersion: 3,
            platforms: { web: { active: null, builds: [] }, mobile: { active: null, builds: [] } },
          },
        });
      if (path === `/v1/ui/builds/${buildId}/manifest`)
        return Response.json({
          buildId,
          platform: "web",
          files: [{ path: "index.html", sha256: sha, sizeBytes: 4, contentType: "text/html" }],
        });
      if (path === `/v1/ui/builds/${buildId}/files/assets/app.js`) return new Response("code");
      return new Response(null, { status: 404 });
    },
  );
  const source = forwardedHomeUiSource({ forward }, deploymentId);
  const signal = new AbortController().signal;
  expect((await source.get(signal)).sourceRevision).toBe(
    "0123456789abcdef0123456789abcdef01234567",
  );
  expect(forward.mock.calls[0]![3]).toEqual({ anyHome: true });
  expect((await source.manifest(buildId, signal)).files).toHaveLength(1);
  const file = { path: "assets/app.js", sha256: sha, sizeBytes: 4, contentType: "text/javascript" };
  expect(new TextDecoder().decode(await source.file(buildId, file, signal))).toBe("code");
  // A body larger than the manifest says is not read into memory as that file.
  await expect(source.file(buildId, { ...file, sizeBytes: 2 }, signal)).rejects.toBeInstanceOf(
    HomeUiSourceError,
  );
  await expect(
    source.file(buildId, { ...file, path: "missing.js" }, signal),
  ).rejects.toBeInstanceOf(HomeUiSourceError);
  for (const [, , , options] of forward.mock.calls) expect(options).toEqual({ anyHome: true });
});

it("refuses another build's manifest", async () => {
  const forward = vi.fn(async () =>
    Response.json({
      buildId: "uib_00000000-0000-4000-8000-000000000002",
      platform: "web",
      files: [{ path: "index.html", sha256: sha, sizeBytes: 1, contentType: "text/html" }],
    }),
  );
  const source = forwardedHomeUiSource({ forward }, createId("deployment") as DeploymentId);
  await expect(source.manifest(buildId, new AbortController().signal)).rejects.toThrow(
    /another build/u,
  );
});

it("changes only the selected Home's desktop/web interface with a guarded owner command", async () => {
  const deploymentId = createId("deployment") as DeploymentId;
  const forward = vi.fn(
    async (
      id: DeploymentId,
      path: string,
      request: Request,
      options?: { readonly anyHome?: boolean },
    ) => {
      expect(options?.anyHome).not.toBe(true);
      expect(id).toBe(deploymentId);
      expect(path).toBe("/v1/rpc/commands.dispatch");
      expect(await request.json()).toEqual({
        type: "ui.activate",
        platform: "web",
        buildId: null,
        expectedActiveBuildId: buildId,
        idempotencyKey: expect.any(String),
      });
      return Response.json({
        ok: true,
        data: { type: "ui.activate", platform: "web", active: null },
      });
    },
  );
  const source = forwardedHomeUiSource({ forward }, deploymentId);
  await source.select(buildId, null);
  expect(forward).toHaveBeenCalledOnce();
  forward.mockResolvedValueOnce(
    Response.json({ ok: true, data: { type: "ui.activate", platform: "mobile", active: null } }),
  );
  await expect(source.select(buildId, null)).rejects.toThrow(/confirm the selection/u);
});
