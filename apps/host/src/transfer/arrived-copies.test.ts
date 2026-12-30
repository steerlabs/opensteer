import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeploymentIdSchema } from "@opensteer/core";
import {
  copyContinuesRunsHeader,
  copyMigrationHeader,
  EntryCount,
} from "@opensteer/deployment-archive";
import { expect, it } from "vitest";
import { arrivedHostCopy, receiveCopies, receiveHostCopy, sideBySide } from "./arrived-copies.js";

it("stops the other copy when one of a Mac's two fails, and says why", async () => {
  const root = await mkdtemp(join(tmpdir(), "arrived-copies-"));
  try {
    // The Home's files have no place to go; Agent home's would be asked for again and again.
    await writeFile(join(root, "arrived"), "in the way");
    const copy = {
      url: "http://127.0.0.1:9/nobody",
      dataKey: Buffer.alloc(32, 7).toString("base64"),
      downloadToken: `otd_${"d".repeat(43)}`,
    };
    const receiving = receiveCopies(join(root, "arrived"), join(root, "Opensteer"), {
      transferId: "dtr_1",
      deploymentId: DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd"),
      archiveId: "arc_0192f4a1-1111-4000-8000-000000000001",
      copies: [
        { name: "host", ...copy },
        { name: "agent-home", ...copy },
      ],
    });
    await expect(receiving).rejects.toMatchObject({
      code: expect.stringMatching(/EEXIST|ENOTDIR/u),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("counts the folders that are there with the files, over all trees", async () => {
  const root = await mkdtemp(join(tmpdir(), "arrived-copies-"));
  try {
    const archiveId = "arc_0192f4a1-1111-4000-8000-000000000001";
    const arrived = join(root, "arrived", archiveId);
    await mkdir(join(arrived, "state"), { recursive: true });
    await writeFile(
      join(arrived, "state", "position.json"),
      JSON.stringify({ applied: { part: 1, chain: "0".repeat(64) }, held: [], complete: true }),
    );
    for (const tree of ["host-plugins", "host-apps"])
      for (let at = 0; at < 20; at += 1)
        await mkdir(join(arrived, tree, `${at}`), { recursive: true });
    const copy = async (to: string, count?: EntryCount) => {
      await mkdir(join(root, to));
      const { copyTree } = await arrivedHostCopy(join(root, "arrived"), archiveId, count);
      await copyTree("host/plugins", join(root, to, "plugins"));
      await copyTree("host/apps", join(root, to, "apps"));
    };
    await copy("all");
    expect(await readdir(join(root, "all", "apps"))).toHaveLength(20);
    // Enough for one of the trees, not for both.
    const enoughForOne = 25 * (128 + join(root, "few", "plugins", "10").length);
    await expect(copy("few", new EntryCount(undefined, enoughForOne))).rejects.toThrow(
      "too many files and folders",
    );
    expect(await readdir(join(root, "few", "plugins"))).toHaveLength(20);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("asks again for a copy that has everything while the other is still on its way", async () => {
  const steps: string[] = [];
  const slow = Promise.withResolvers<number>();
  const waited = Promise.withResolvers<void>();
  const received = sideBySide(
    [
      async () => {
        steps.push("host has everything");
        return 0;
      },
      () => slow.promise,
    ],
    undefined,
    async (signal) => {
      steps.push("waits");
      if (steps.length < 4) return;
      waited.resolve();
      // It waits no longer than for the other.
      await new Promise((_, reject) => signal.addEventListener("abort", reject, { once: true }));
    },
  );
  // The pause it had everything for may be over: the next one begins only once it asked again.
  await waited.promise;
  expect(steps).toEqual(["host has everything", "waits", "host has everything", "waits"]);
  slow.resolve(0);
  await expect(received).resolves.toBe(0);
});

it("says how the other ended, also while one that has everything waits", async () => {
  const received = sideBySide(
    [async () => 0, async () => 6],
    undefined,
    (signal) =>
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      ),
  );
  await expect(received).resolves.toBe(6);
});

it("keeps what an earlier move brought until this one has everything", async () => {
  const root = await mkdtemp(join(tmpdir(), "arrived-copies-"));
  const nobody = createServer((_request, response) => void response.writeHead(404).end());
  await new Promise<void>((resolve) => nobody.listen(0, "127.0.0.1", resolve));
  try {
    const earlier = "arc_0192f4a1-2222-4000-8000-000000000002";
    await mkdir(join(root, earlier));
    await expect(
      receiveHostCopy(root, {
        transferId: "dtr_1",
        deploymentId: DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd"),
        archiveId: "arc_0192f4a1-1111-4000-8000-000000000001",
        copies: [
          {
            name: "host",
            url: `http://127.0.0.1:${(nobody.address() as AddressInfo).port}/copy`,
            dataKey: Buffer.alloc(32, 7).toString("base64"),
            downloadToken: `otd_${"d".repeat(43)}`,
          },
        ],
      }),
    ).resolves.toBe(8);
    expect(await readdir(root)).toEqual([earlier]);
  } finally {
    await new Promise((resolve) => nobody.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

it("says which data this computer's Opensteer can read where it is told to, and always that it goes on with Runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "arrived-copies-"));
  const said: unknown[] = [];
  const nobody = createServer((request, response) => {
    said.push([request.headers[copyMigrationHeader], request.headers[copyContinuesRunsHeader]]);
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => nobody.listen(0, "127.0.0.1", resolve));
  try {
    const copy = {
      url: `http://127.0.0.1:${(nobody.address() as AddressInfo).port}/copy`,
      dataKey: Buffer.alloc(32, 7).toString("base64"),
      downloadToken: `otd_${"d".repeat(43)}`,
    };
    const offer = {
      transferId: "dtr_1",
      deploymentId: DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd"),
      archiveId: "arc_0192f4a1-1111-4000-8000-000000000001",
      copies: [{ name: "host" as const, ...copy }],
    };
    await receiveHostCopy(join(root, "cloud"), offer, undefined, "0002_second");
    expect(said).toEqual([["0002_second", "1"]]);
    await receiveHostCopy(join(root, "mac"), offer);
    expect(said.at(-1)).toEqual([undefined, "1"]);
  } finally {
    nobody.close();
    await rm(root, { recursive: true, force: true });
  }
});
