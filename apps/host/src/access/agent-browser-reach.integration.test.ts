import { randomUUID } from "node:crypto";
import {
  agentAccessView,
  agentConsentFacts,
  agentUseRows,
  browserSharing,
  draftFromGrant,
} from "@opensteer/client/access";
import { connectedAgentRoster } from "@opensteer/client/host";
import { createId, type AgentGrant } from "@opensteer/core";
import { AgentConnectionStore } from "@opensteer/database";
import { describeStore } from "@opensteer/database/test-support/store";
import { MachineSummarySchema, compileDevicePolicy } from "@opensteer/protocol";
import { expect } from "vitest";
import { addMac } from "../plugins/parts/mac-app.test-support.js";
import { accessView } from "./access-view.js";

describeStore("Browser rows and the Home’s reach", (it) => {
  for (const separate of [true, false]) {
    it(`matches the ${separate ? "current" : "older"} Home across grants and owners`, async ({
      storeFixture,
    }) => {
      const { database, store } = storeFixture;
      const { userId } = await storeFixture.createRunFixture("browser-rows");
      const runnerId = await storeFixture.enrollBrowserRunner(userId, "Home");
      const home = { runnerId, deviceId: await store.requireSelfDeviceId(runnerId) };
      const mac = await addMac(database, runnerId, "Studio Mac");
      async function fileRule(files: "allow" | "ask" | "selected", path?: string) {
        const accessPolicy = compileDevicePolicy({
          main: false,
          off: false,
          rules: {
            preset: "allow",
            files,
            kept: { browser: true, runTasks: true, forwarding: false },
          },
          shares: path ? [{ path, mode: "read" }] : [],
        });
        await database
          .updateTable("devices")
          .set({ accessPolicy })
          .where("id", "=", mac.deviceId)
          .execute();
      }
      await fileRule("allow");
      const connections = new AgentConnectionStore(database);
      const empty = { scope: "selected", tasks: false, resources: [] } as const;
      const connect = async (label: string) =>
        (
          await connections.createToken({
            connectionId: createId("agentConnection"),
            userId,
            label,
            accessMode: "approval-required",
            tokenHash: randomUUID(),
            grant: empty,
          })
        ).connection;
      const agent = await connect("Helper");
      const other = await connect("Another");
      const machines = [home, mac].map(({ deviceId, runnerId }) =>
        MachineSummarySchema.parse({
          id: deviceId,
          selfRunnerId: runnerId,
          name: deviceId === home.deviceId ? "Home" : "Studio Mac",
          ownership: "mine",
          status: "online",
          modules: {},
          allowedModules: [],
          revocable: false,
          access: null,
          detail: null,
          lastSeenAt: null,
          expiresAt: null,
          enrollmentId: null,
        }),
      );

      async function browsers({ deviceId, runnerId }: typeof home) {
        const profiles = ["ordinary", "other local", "other cloud", "own"].map((name) => {
          const id = createId("browserProfile");
          return {
            id,
            name,
            title: name,
            detail: "",
            device: null,
            deviceId,
            homeRunnerId: runnerId,
            madeFor: name === "ordinary" ? undefined : name === "own" ? agent.id : other.id,
            resource: { kind: "browser-profile" as const, profileId: id },
          };
        });
        // On an older Home there was no exclusion for ownership. Keep the owner
        // in the client data so a newer client cannot assume it meant separation.
        await database
          .insertInto("browserProfiles")
          .values(
            profiles.map(({ id, name, homeRunnerId, madeFor }) => ({
              id,
              name: name + " " + deviceId,
              ownerId: userId,
              homeRunnerId,
              hostedBrowserId: name === "other cloud" ? randomUUID() : null,
              madeForConnectionId: separate ? (madeFor ?? null) : null,
              createdAt: new Date(),
              updatedAt: new Date(),
            })),
          )
          .execute();
        return { profiles, deviceId, cloudProfiles: new Set([profiles[2]!.id]) };
      }
      const main = await browsers(home);
      const second = await browsers(mac);
      type Row = "files" | "folders" | "included" | "off" | "on";
      async function check(
        label: string,
        { profiles, deviceId, cloudProfiles }: typeof main,
        grant: AgentGrant,
        expected: Row[],
      ) {
        await database
          .updateTable("agentConnections")
          .set({ grant })
          .where("id", "=", agent.id)
          .execute();
        const view = await accessView(database, userId, null, undefined, { reach: true });
        if (!separate) delete view.reach!.separateAgentBrowsers;
        const draft = draftFromGrant(grant);
        const page = agentAccessView(view, draft, "approval-required", {
          profiles,
          madeFor: { id: agent.id, name: agent.label },
        });
        const browser = { homes: null, defaultHome: null, profiles };
        const input = { draft, view, browser, machines, cloudProfiles };
        const rows = agentUseRows({ ...input, page, appearance: "connected" });
        expect(rows.profiles).toHaveLength(expected.length);
        const roster = connectedAgentRoster({
          connections: [{ ...agent, grant, latestOperation: null }],
          now: [],
        });
        const before = browserSharing(view, roster, other.id, { deviceId });
        for (const [index, row] of rows.profiles.entries()) {
          const { id, name } = row.profile;
          const message = label + " / " + name;
          const reached = view.reach!.browsers.find((b) => b.profileId === id)!;
          const after = reached.agents.some((a) => a.connectionId === agent.id);
          expect(row.on, message).toBe(after);
          expect(!!browserSharing(view, roster, other.id, { profileId: id }), message).toBe(after);
          if (name === "other local" && !row.direct) expect(!!before, message).toBe(after);
          const via = expected[index];
          const implicit = via === "files" || via === "folders";
          expect(row.on, message).toBe(via !== "off");
          expect(row.covered, message).toBe(implicit || via === "included");
          expect(row.includedWithFiles, message).toBe(implicit);
          if (via === "files") expect(row.detail, message).toBe("Included with files and commands");
          if (via === "folders")
            expect(row.detail, message).toBe("Included with the folders you share");
          if (grant.scope === "selected")
            expect(row.rule, message).toMatchObject({ on: row.on, disabled: row.covered });
        }

        if (grant.scope === "selected" && grant.files?.length) {
          // Before connecting there is no maker id. Check both the switches
          // and what remains visible when the person leaves consent folded.
          const consent = agentAccessView(view, draft, "approval-required", { profiles });
          const review = agentUseRows({ ...input, page: consent, appearance: "consent" });
          const facts = agentConsentFacts({ ...input, page: consent });
          const detail = facts.rows.find((fact) => fact.kind === "files")?.detail.join(" ");
          for (const [i, row] of review.profiles.entries()) {
            expect(row.on, label).toBe(rows.profiles[i]!.on);
            expect(row.covered, label).toBe(rows.profiles[i]!.covered);
            if (expected[i] === "folders")
              expect(row.detail, label).toBe("Included with the folders you share.");
          }
          if (expected.includes("folders"))
            expect(detail, label).toBe(
              "Commands are off. These folders may contain browser data and sign-ins.",
            );
          const reached = view.reach!.devices.find((d) => d.deviceId === deviceId)!;
          const active = view.devices.find((d) => d.deviceId === deviceId)!.files!.rule !== "ask";
          expect(
            reached.agents.some((a) => a.connectionId === agent.id),
            label,
          ).toBe(active);
        }
      }

      // Columns are ordinary, another agent’s local, another agent’s cloud, and own.
      const broad: Row[] = ["files", "files", separate ? "off" : "included", "files"];
      const whole: Row[] = separate
        ? ["included", "off", "off", "included"]
        : ["included", "included", "included", "included"];
      const files: Row[] = ["files", "files", "off", "files"];
      const computer = (deviceId: typeof home.deviceId): AgentGrant => ({
        ...empty,
        resources: [{ kind: "device", deviceId }],
      });
      await check("Everything", main, { scope: "everything" }, broad);
      await check("Whole main computer", main, computer(home.deviceId), whole);
      await check("Tasks", main, { ...empty, tasks: true }, files);
      const onMac = { ...empty, files: [mac.deviceId] };
      await check("Files on second computer", second, onMac, files);
      await check("Whole second computer", second, computer(mac.deviceId), broad);
      const folders: Row[] = ["folders", "folders", "off", "folders"];
      const off: Row[] = ["off", "off", "off", "off"];
      await fileRule("ask");
      await check("Ask first", second, onMac, off);
      await check("Whole computer, ask for files", second, computer(mac.deviceId), whole);
      // The picker expands ~. Also exercise unexpanded and root paths in saved data.
      for (const [path, expected] of [
        ["~/Projects", off],
        ["/Users/Pat/Projects", off],
        ["~", folders],
        ["/Users/Pat", folders],
        ["/Users/Pat/Library", folders],
        ["/", folders],
      ] as const) {
        await fileRule("selected", path);
        await check("Folder " + path, second, onMac, expected);
      }
      for (const profile of main.profiles)
        await check(
          "Single browser " + profile.name,
          main,
          { ...empty, resources: [profile.resource] },
          main.profiles.map((p) => (p.id === profile.id ? "on" : "off")),
        );
    });
  }
});
