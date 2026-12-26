import {
  CloudComputerReleaseFeedResponseSchema,
  cloudComputerReleaseFeedPath,
} from "@opensteer/control-plane-protocol";
import { expect, it } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { newerVersion } from "./home-releases.js";
import { runCloudComputerOperator } from "./operator.js";

it("compares versions as numbers", () => {
  expect(newerVersion("0.2.100", "0.2.99")).toBe(true);
  expect(newerVersion("0.3.0", "0.2.999")).toBe(true);
  expect(newerVersion("0.2.99", "0.2.100")).toBe(false);
  expect(newerVersion("1.2.3", "1.2.3")).toBe(false);
});

integration("the release a Cloud Computer is given", () => {
  const f = cloudComputerFixture();
  const { cloud, config, database } = f;
  Object.assign(config, {
    restoreRead: { database: "0001_read", postgres: `postgres:18-alpine@sha256:${"e".repeat(64)}` },
  });
  const operator = (...args: string[]) => runCloudComputerOperator(cloud, args);
  const name = async (version: string) => {
    const digest = version.replaceAll(".", "").padEnd(64, "b");
    const images = Object.fromEntries(
      Object.keys(config.release.images).map((image) => [
        image,
        `example.test/${image}@sha256:${digest}`,
      ]),
    );
    const release = { ...config.release, version, installerSha256: digest, images };
    const row = {
      release: JSON.stringify(release),
      sourceSha: "c".repeat(40),
      state: "named" as const,
      why: null,
      lookedAt: f.now,
      namedAt: f.now,
    };
    await database
      .insertInto("homeReleases")
      .values({ version, ...row })
      .execute();
    return release;
  };
  const given = async () => ((await operator("home-releases")) as { given: string | null }).given;

  it("is the newest one named, never older than the settings', and falls back on a hold", async () => {
    expect(await given()).toBe("1.2.3");
    await name("1.2.2");
    expect(await given()).toBe("1.2.3");
    await name("1.2.9");
    await name("1.2.10");
    expect(await given()).toBe("1.2.10");

    await expect(operator("home-release-hold", "1.2.10")).rejects.toThrow("Usage");
    expect(await operator("home-release-hold", "1.2.10", "tasks", "stop")).toMatchObject({
      given: "1.2.9",
      releases: [{ version: "1.2.10", state: "held", why: "tasks stop" }, {}, {}],
    });
    // Also one this Account has not seen yet.
    await operator("home-release-hold", "1.2.11", "reported by a person");
    expect(await given()).toBe("1.2.9");
    // The end of a hold names nothing by itself: the release is looked at anew.
    await operator("home-release-unhold", "1.2.10");
    expect(await given()).toBe("1.2.9");
    await expect(operator("home-release-unhold", "1.2.9")).rejects.toThrow("Nobody holds");
    await expect(operator("home-release-hold", "latest", "why")).rejects.toThrow("x.y.z");
  });

  it("is none, and a Home is told nothing, while the only one there is is held", async () => {
    const { id } = await f.buy();
    const made = (await f.getDesired(id))!;
    const booted = await f.bootable(made);
    expect((await f.complete(made)).statusCode).toBe(200);
    const { clientId, clientSecret } = booted.managedHome!.oidc;
    const authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    const feed = () =>
      f.http({ method: "GET", url: cloudComputerReleaseFeedPath(id), headers: { authorization } });
    expect((await feed()).statusCode).toBe(200);
    expect(await operator("home-release-hold", "1.2.3", "tasks stop")).toMatchObject({
      given: null,
    });
    expect((await feed()).statusCode).toBe(503);
    await operator("home-release-unhold", "1.2.3");
    expect((await feed()).statusCode).toBe(200);
  });

  it("reaches a new computer, and a running Home through its feed", async () => {
    await name("1.2.10");
    const { id } = await f.buy();
    const made = (await f.getDesired(id))!;
    expect(made.release.version).toBe("1.2.10");
    const booted = await f.bootable(made);
    expect((await f.complete(made)).statusCode).toBe(200);
    const { clientId, clientSecret } = booted.managedHome!.oidc;
    const authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    const next = await name("1.3.0");
    const answer = await f.http({
      method: "GET",
      url: cloudComputerReleaseFeedPath(id),
      headers: { authorization },
    });
    expect(CloudComputerReleaseFeedResponseSchema.parse(answer.json())).toMatchObject({
      release: { version: "1.3.0", images: next.images },
      recipe: { url: next.installerUrl, sha256: next.installerSha256 },
    });
    // Rebuilt, it starts on what is given out then.
    await operator("reissue-bootstrap", id);
    expect((await f.getDesired(id))!.release.version).toBe("1.3.0");
  });
});
