import { withoutCompany } from "@opensteer/database/test-support/company";
import { createId, DeviceIdSchema, OpensteerError } from "@opensteer/core";
import { RunnerBootIdSchema } from "@opensteer/protocol";
import {
  createRunnerAuthenticationSignature,
  createRunnerAuxiliarySignature,
  createRunnerEnrollmentSignature,
  hashRunnerEnrollmentToken,
  runnerPublicKeyFingerprint,
} from "@opensteer/runner-auth";
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { RunnerAuthenticator } from "./runner-authenticator.js";

describe("Runner v2 wire admission", () => {
  const pair = generateKeyPairSync("ed25519");
  const publicKeyPem = pair.publicKey.export({ format: "pem", type: "spki" }).toString();
  const authenticator = new RunnerAuthenticator({
    issuancePrivateKey: pair.privateKey,
    store: {} as never,
  });
  function enrollment() {
    const challenge = authenticator.issueChallenge();
    const descriptor = {
      bootId: "rbt_11111111-1111-4111-8111-111111111111",
      runnerId: createId("runner"),
      runnerKind: "local",
      name: "  signed spelling  ",
      runtimeVersion: "test",
      capabilities: ["future-capability"],
      future: { nested: [true, null] },
      device: { form: "laptop", platform: "linux", future: true },
      modules: {
        browser: {
          runtimeId: "chromium",
          future: { nested: 7 },
          signIn: { version: 3, extra: true },
        },
        futureModule: { kind: "future" },
      },
    };
    const credential = { kind: "host-enrollment-token" as const, enrollmentToken: "x".repeat(40) };
    return {
      challenge,
      proof: {
        type: "runner.enroll" as const,
        proofFormatVersion: 2,
        challengeId: challenge.challengeId,
        descriptor,
        credential,
        publicKeyPem,
        signature: createRunnerEnrollmentSignature(pair.privateKey, {
          challenge,
          descriptor,
          credential,
          publicKeyPem,
        }),
      },
    };
  }
  it("tells a phone's app nothing it does not know, and a computer what this Host can do", () => {
    // Released phone apps read exactly these and end the connection at any other field.
    expect(Object.keys(authenticator.issueChallenge("phone")).sort()).toEqual([
      "challengeId",
      "expiresAt",
      "hostSessionId",
      "nonce",
      "proofFormatVersion",
      "type",
    ]);
    expect(authenticator.issueChallenge()).toMatchObject({
      taskWork: true,
      harnessCatalogV2: true,
    });
  });
  it("verifies the raw descriptor before stripping or normalizing any advertisement", async () => {
    const { challenge, proof } = enrollment();
    const verified = await authenticator.verifyProof(challenge, proof);
    expect(verified.descriptor).toMatchObject({
      name: "signed spelling",
      capabilities: [],
      modules: { browser: { runtimeId: "chromium", signIn: { version: 3 } } },
    });
    expect(JSON.stringify(verified)).not.toContain("future");
    await expect(
      authenticator.verifyProof(challenge, {
        ...proof,
        descriptor: { ...proof.descriptor, name: "signed spelling" },
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      authenticator.verifyProof(challenge, {
        ...proof,
        descriptor: { ...proof.descriptor, future: { nested: [false, null] } },
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
  });
  it("refuses other proof formats before enrollment or identity lookup with an update instruction", async () => {
    for (const proofFormatVersion of [undefined, 1, 3]) {
      const { challenge, proof } = enrollment();
      await expect(
        authenticator.verifyProof(challenge, { ...proof, proofFormatVersion }),
      ).rejects.toMatchObject({
        reason: "runner-proof-format-mismatch",
        message: expect.stringMatching(/update/i),
      });
    }
  });
});

describe("RunnerAuthenticator enrollment issuance", () => {
  it("returns an exact deterministic replay while giving the store only a token digest", async () => {
    const pair = generateKeyPairSync("ed25519");
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    let durable:
      | {
          readonly expiresAt: Date;
          readonly id: string;
          readonly requestFingerprint: string;
          readonly runnerKind: "main" | "local" | "managed";
          readonly tokenHash: string;
        }
      | undefined;
    const createRunnerEnrollment = vi.fn(
      async (input: {
        readonly expiresAt: Date;
        readonly id: string;
        readonly requestFingerprint: string;
        readonly runnerKind: "main" | "local" | "managed";
        readonly tokenHash: string;
      }) => {
        if (!durable) durable = input;
        else if (
          durable.requestFingerprint !== input.requestFingerprint ||
          durable.runnerKind !== input.runnerKind ||
          durable.tokenHash !== input.tokenHash
        ) {
          throw new OpensteerError({ code: "conflict", message: "idempotency conflict" });
        }
        return {
          expiresAt: durable.expiresAt,
          id: durable.id,
          runnerKind: durable.runnerKind,
          tokenHash: durable.tokenHash,
        };
      },
    );
    const authenticator = new RunnerAuthenticator({
      issuancePrivateKey: pair.privateKey,
      now: () => now,
      store: { createRunnerEnrollment } as never,
    });
    const request = {
      allowedModules: ["shell"] as const,
      createdBy: createId("user"),
      idempotencyKey: "install-example-mac-1",
      lifetimeSeconds: 600,
      name: "Alex's Mac",
      runnerKind: "local" as const,
    };

    const first = await authenticator.createEnrollment(request);
    now += 30_000;
    const replay = await authenticator.createEnrollment(request);

    expect(replay).toEqual(first);
    // A computer the person connects runs tasks, whatever its app asked for.
    expect(createRunnerEnrollment.mock.calls[0]?.[0]).toMatchObject({
      allowedModules: ["agents", "browser", "integrations", "messaging", "shell"],
      issuanceModules: ["shell"],
    });
    expect(first.enrollmentId).toBe(durable?.id);
    expect(first.token).toHaveLength(86);
    expect(durable?.tokenHash).toBe(hashRunnerEnrollmentToken(first.token));
    expect(JSON.stringify(createRunnerEnrollment.mock.calls)).not.toContain(first.token);
    await expect(
      authenticator.createEnrollment({ ...request, lifetimeSeconds: 900 }),
    ).rejects.toMatchObject({ code: "conflict" });
    // The grant is part of what a token means, so the same key asking for a
    // different set of modules is a different request, not a replay.
    await expect(
      authenticator.createEnrollment({ ...request, allowedModules: ["shell", "browser"] }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("mints a temporary computer's token as its own request, and tells the store", async () => {
    const pair = generateKeyPairSync("ed25519");
    const durable = new Map<string, string>();
    const createRunnerEnrollment = vi.fn(
      async (input: {
        readonly expiresAt: Date;
        readonly id: string;
        readonly idempotencyKey: string;
        readonly requestFingerprint: string;
        readonly runnerKind: "main" | "local" | "managed";
        readonly tokenHash: string;
      }) => {
        const fingerprint = durable.get(input.idempotencyKey);
        if (fingerprint !== undefined && fingerprint !== input.requestFingerprint)
          throw new OpensteerError({ code: "conflict", message: "idempotency conflict" });
        durable.set(input.idempotencyKey, input.requestFingerprint);
        return { ...input };
      },
    );
    const authenticator = new RunnerAuthenticator({
      issuancePrivateKey: pair.privateKey,
      store: { createRunnerEnrollment } as never,
    });
    const request = {
      allowedModules: ["agents", "shell"] as const,
      createdBy: createId("user"),
      idempotencyKey: "cloud-worker-1",
      lifetimeSeconds: 600,
      name: "Cloud worker",
      runnerKind: "local" as const,
    };
    await authenticator.createEnrollment(request);
    expect(createRunnerEnrollment.mock.calls[0]?.[0]).not.toHaveProperty("ephemeral");
    // The same key asking for the other lifecycle is a different request, never a replay.
    await expect(
      authenticator.createEnrollment({ ...request, ephemeral: true }),
    ).rejects.toMatchObject({ code: "conflict" });
    await authenticator.createEnrollment({
      ...request,
      ephemeral: true,
      idempotencyKey: "cloud-worker-2",
    });
    expect(createRunnerEnrollment.mock.calls[2]?.[0]).toMatchObject({ ephemeral: true });
    expect(durable.get("cloud-worker-1")).not.toBe(durable.get("cloud-worker-2"));
  });

  it("mints Android screen control for the phone it was resolved to, as its own request", async () => {
    const pair = generateKeyPairSync("ed25519");
    const durable = new Map<string, string>();
    const createRunnerEnrollment = vi.fn(
      async (input: {
        readonly expiresAt: Date;
        readonly id: string;
        readonly idempotencyKey: string;
        readonly requestFingerprint: string;
        readonly runnerKind: "main" | "local" | "managed";
        readonly screenSetup?: unknown;
        readonly tokenHash: string;
      }) => {
        const fingerprint = durable.get(input.idempotencyKey);
        if (fingerprint !== undefined && fingerprint !== input.requestFingerprint)
          throw new OpensteerError({ code: "conflict", message: "idempotency conflict" });
        durable.set(input.idempotencyKey, input.requestFingerprint);
        return { ...input, screenSetup: input.screenSetup ?? null };
      },
    );
    const authenticator = new RunnerAuthenticator({
      issuancePrivateKey: pair.privateKey,
      store: { createRunnerEnrollment } as never,
    });
    const request = {
      createdBy: createId("user"),
      idempotencyKey: "pixel-screen",
      lifetimeSeconds: 600,
      name: "Pixel",
    };
    const phoneId = DeviceIdSchema.parse(createId("device"));
    const asked = {
      target: { kind: "phone" as const, deviceId: phoneId },
      access: "read-write" as const,
      identityHash: "a".repeat(64),
      proof: {
        runnerId: createId("runner"),
        nonce: "n".repeat(22),
        issuedAt: new Date().toISOString(),
        signature: "s".repeat(86),
      },
    };
    const setup = {
      access: "read-write" as const,
      deviceId: phoneId,
      identityHash: "a".repeat(64),
    };
    const first = await authenticator.createPhoneEnrollment({
      ...request,
      screen: { request: asked, setup },
    });
    expect(createRunnerEnrollment.mock.calls[0]?.[0]).toMatchObject({
      allowedModules: ["browser", "integrations"],
      deviceProfile: "android-screen",
      screenSetup: setup,
    });
    expect(first.screenSetup).toEqual(setup);
    // What was asked is the request, not what it resolved to: a retry carrying a newer proof
    // from the same app, or resolving to another phone by now, is the same enrollment.
    const replay = await authenticator.createPhoneEnrollment({
      ...request,
      screen: {
        request: { ...asked, proof: { ...asked.proof, nonce: "m".repeat(22) } },
        setup: { ...setup, deviceId: null },
      },
    });
    expect(replay.token).toBe(first.token);
    // Another phone, other access, identity or app, or no screen at all is a different request.
    for (const other of [
      { ...asked, target: { kind: "new" as const } },
      {
        ...asked,
        target: { kind: "phone" as const, deviceId: DeviceIdSchema.parse(createId("device")) },
      },
      { ...asked, access: "read" as const },
      { ...asked, identityHash: "b".repeat(64) },
      { ...asked, proof: { ...asked.proof, runnerId: createId("runner") } },
      undefined,
    ])
      await expect(
        authenticator.createPhoneEnrollment({
          ...request,
          ...(other ? { screen: { request: other, setup } } : {}),
        }),
      ).rejects.toMatchObject({ code: "conflict" });
    // An enrollment without it signs what it always did, so earlier tokens still replay.
    await authenticator.createPhoneEnrollment({ ...request, idempotencyKey: "pixel-app" });
    expect(createRunnerEnrollment.mock.calls.at(-1)?.[0]).not.toHaveProperty("deviceProfile");
    expect(createRunnerEnrollment.mock.calls.at(-1)?.[0]).not.toHaveProperty("screenSetup");
    // An iPhone's screen is set up from its Mac.
    await expect(
      authenticator.createPhoneEnrollment({
        ...request,
        idempotencyKey: "iphone",
        profile: "iphone",
        screen: { request: asked, setup },
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
  });

  it("refuses an auxiliary ticket for a module the enrollment never granted", () => {
    const pair = generateKeyPairSync("ed25519");
    const authenticator = new RunnerAuthenticator({
      issuancePrivateKey: pair.privateKey,
      store: {} as never,
    });
    const identity = {
      allowedModules: ["agents"],
      bootId: RunnerBootIdSchema.parse("rbt_11111111-1111-4111-8111-111111111111"),
      connectionGeneration: 1,
      connectionId: "rcn_11111111-1111-4111-8111-111111111111",
      modules: { browser: { wireVersion: 2 as const, runtimeId: "chromium" } },
      runnerId: createId("runner"),
    } as never;

    expect(() => authenticator.issueAuxiliaryTicket(identity, "browser")).toThrow(
      /does not allow the browser module/u,
    );
  });

  it("burns an auxiliary ticket so it can open exactly one stream", async () => {
    const pair = generateKeyPairSync("ed25519");
    const runnerPair = generateKeyPairSync("ed25519");
    const runnerId = createId("runner");
    const bootId = RunnerBootIdSchema.parse("rbt_11111111-1111-4111-8111-111111111111");
    const authenticator = new RunnerAuthenticator({
      issuancePrivateKey: pair.privateKey,
      store: {
        company: withoutCompany(),
        runnerForAuthentication: async () => ({
          allowedModules: ["browser"],
          connectionGeneration: 3,
          environmentIds: [],
          publicKeyFingerprint: runnerPublicKeyFingerprint(runnerPair.publicKey),
          publicKeyPem: runnerPair.publicKey.export({ format: "pem", type: "spki" }).toString(),
          revokedAt: null,
          runnerId,
          runnerKind: "managed",
        }),
      } as never,
    });
    const identity = {
      allowedModules: ["browser"],
      bootId,
      connectionGeneration: 3,
      connectionId: "rcn_11111111-1111-4111-8111-111111111111",
      modules: { browser: { wireVersion: 2 as const, runtimeId: "chromium" } },
      runnerId,
    } as never;
    const { ticket } = authenticator.issueAuxiliaryTicket(identity, "browser");
    const challenge = authenticator.issueAuxiliaryChallenge("browser");
    const proof = {
      bootId,
      challengeId: challenge.challengeId,
      module: "browser",
      runnerId,
      signature: createRunnerAuxiliarySignature(runnerPair.privateKey, {
        bootId,
        challenge,
        module: "browser",
        runnerId,
        ticket,
      }),
      ticket,
    } as never;

    await expect(authenticator.verifyAuxiliary(challenge, proof)).resolves.toMatchObject({
      module: "browser",
    });
    // The same proof is worth nothing from elsewhere: this key is a Home's own browser's.
    await expect(authenticator.verifyAuxiliary(challenge, proof, true)).rejects.toMatchObject({
      code: "unauthorized",
    });
    const second = authenticator.issueAuxiliaryChallenge("browser");
    await expect(
      authenticator.verifyAuxiliary(second, {
        ...(proof as object),
        challengeId: second.challengeId,
        signature: createRunnerAuxiliarySignature(runnerPair.privateKey, {
          bootId,
          challenge: second,
          module: "browser",
          runnerId,
          ticket,
        }),
      } as never),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("RunnerAuthenticator identity refusals", () => {
  const runnerId = createId("runner");
  const runnerPair = generateKeyPairSync("ed25519");

  function authenticatorFor(runner: Record<string, unknown> | null) {
    return new RunnerAuthenticator({
      issuancePrivateKey: generateKeyPairSync("ed25519").privateKey,
      store: { company: withoutCompany(), runnerForAuthentication: async () => runner } as never,
    });
  }

  function proofFor(authenticator: RunnerAuthenticator) {
    const challenge = authenticator.issueChallenge();
    const descriptor = {
      bootId: RunnerBootIdSchema.parse("rbt_11111111-1111-4111-8111-111111111111"),
      capabilities: [],
      modules: { browser: { wireVersion: 2 as const, runtimeId: "chromium" } },
      name: "Studio Mac",
      runnerId,
      runnerKind: "local" as const,
      runtimeVersion: "test",
    };
    return {
      challenge,
      proof: {
        challengeId: challenge.challengeId,
        descriptor,
        signature: createRunnerAuthenticationSignature(runnerPair.privateKey, {
          challenge,
          descriptor,
        }),
        proofFormatVersion: 2,
        type: "runner.authenticate",
      } as never,
    };
  }

  const enrolled = {
    deviceProfile: null,
    allowedModules: ["browser"],
    connectionGeneration: 3,
    environmentIds: [],
    publicKeyFingerprint: runnerPublicKeyFingerprint(runnerPair.publicKey),
    publicKeyPem: runnerPair.publicKey.export({ format: "pem", type: "spki" }).toString(),
    revokedAt: null,
    runnerId,
    runnerKind: "local",
  };

  it("authenticates a legacy browser descriptor without losing its other modules", async () => {
    const environmentId = createId("environment");
    const descriptor = {
      bootId: RunnerBootIdSchema.parse("rbt_11111111-1111-4111-8111-111111111111"),
      capabilities: ["run-events-v2"],
      modules: {
        agents: {
          environmentIds: [environmentId],
          harnessDrivers: [],
        },
        browser: { runtimeId: "older-browser" },
        integrations: { platform: "darwin" },
        shell: {
          platform: "darwin",
          hostPublicKey:
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        },
      },
      name: "Studio Mac",
      runnerId,
      runnerKind: "local" as const,
      runtimeVersion: "older-build",
    };
    const authenticateRunnerConnection = vi.fn(async () => ({
      allowedModules: ["agents", "browser", "integrations", "shell"],
      connectionGeneration: 4,
      personalRemoteAccessGeneration: null,
    }));
    const authenticator = new RunnerAuthenticator({
      issuancePrivateKey: generateKeyPairSync("ed25519").privateKey,
      store: {
        company: withoutCompany(),
        authenticateRunnerConnection,
        runnerForAuthentication: async () => ({
          ...enrolled,
          allowedModules: ["agents", "browser", "integrations", "shell"],
          environmentIds: [environmentId],
          publicKeyFingerprint: runnerPublicKeyFingerprint(runnerPair.publicKey),
        }),
      } as never,
    });
    const challenge = authenticator.issueChallenge();
    const proof = {
      challengeId: challenge.challengeId,
      descriptor,
      signature: createRunnerAuthenticationSignature(runnerPair.privateKey, {
        challenge,
        descriptor: descriptor as never,
      }),
      proofFormatVersion: 2,
      type: "runner.authenticate",
    } as never;

    await expect(authenticator.authenticate(challenge, proof)).resolves.toMatchObject({
      environmentIds: [environmentId],
      modules: {
        agents: expect.any(Object),
        browser: { runtimeId: "older-browser" },
        integrations: { platform: "darwin" },
        shell: expect.any(Object),
      },
    });
    expect(authenticateRunnerConnection).toHaveBeenCalledWith(descriptor);
  });

  it("hears of the Home's own browser only its browser, and never as a phone or a computer to update", async () => {
    const lies = {
      agentsStoppedSince: new Date().toISOString(),
      bootId: RunnerBootIdSchema.parse("rbt_11111111-1111-4111-8111-111111111111"),
      machineBootId: "another-machine",
      capabilities: ["plugin-servers-v1", "runner-power-state-v1", "runner-agent-stop-v1"],
      device: { app: "opensteer", form: "desktop", platform: "macos" },
      deviceFacts: { permissions: {} },
      modules: { browser: { wireVersion: 2, runtimeId: "chromium", passkeys: 1 } },
      name: "Studio Mac",
      runnerId,
      runnerKind: "local",
      runtimeVersion: "test",
    };
    const admit = (
      allowedModules: readonly string[],
      remote?: boolean,
      revokedAt: Date | null = null,
    ) => {
      const runner = {
        ...enrolled,
        allowedModules,
        personalRemoteAccessGeneration: null,
        revokedAt,
      };
      const authenticator = new RunnerAuthenticator({
        issuancePrivateKey: generateKeyPairSync("ed25519").privateKey,
        store: {
          company: withoutCompany(),
          authenticateRunnerConnection: async () => runner,
          runnerForAuthentication: async () => runner,
        } as never,
      });
      const challenge = authenticator.issueChallenge();
      const proof = {
        challengeId: challenge.challengeId,
        descriptor: lies,
        signature: createRunnerAuthenticationSignature(runnerPair.privateKey, {
          challenge,
          descriptor: lies as never,
        }),
        proofFormatVersion: 2,
        type: "runner.authenticate",
      } as never;
      return {
        identity: () => authenticator.authenticate(challenge, proof, remote),
        update: () => authenticator.authenticateUpdateRefusal(challenge, proof),
      };
    };
    const own = await admit(["browser"]).identity();
    expect(own).toMatchObject({ allowedModules: ["browser"], capabilities: [], runnerId });
    expect(own.modules).toEqual({ browser: { wireVersion: 2, runtimeId: "chromium" } });
    for (const word of ["agentsStoppedSince", "machineBootId", "device", "deviceFacts"])
      expect(own, word).not.toHaveProperty(word);
    await expect(admit(["browser"]).update()).rejects.toMatchObject({ code: "unauthorized" });
    // Nor is its key taken from anywhere but beside the Home.
    await expect(admit(["browser"], true).identity()).rejects.toMatchObject({
      code: "unauthorized",
    });
    // Nor is it said elsewhere whether that key was ended. Beside the Home it is, as to any device.
    const ended = new Date();
    const words = async (answer: Promise<unknown>) => {
      const error = await answer.then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(OpensteerError);
      const { code, message, reason } = error as OpensteerError;
      return { code, message, reason };
    };
    const plain = await words(admit(["browser"], true).identity());
    expect(await words(admit(["browser"], true, ended).identity())).toEqual(plain);
    expect(await words(admit(["browser"], false, ended).update())).toEqual(plain);
    expect(await words(admit(["browser"], false, ended).identity())).not.toEqual(plain);
    // Any other device is heard as before, from wherever it comes.
    const phone = admit(["browser", "integrations"], true);
    await expect(phone.identity()).resolves.toMatchObject({
      capabilities: lies.capabilities,
      device: lies.device,
      machineBootId: lies.machineBootId,
      modules: { browser: { passkeys: 1 } },
    });
    await expect(admit(["browser", "integrations"]).update()).resolves.toMatchObject({ runnerId });
  });

  it("tells the Home each time a temporary computer is admitted, and nothing for any other", async () => {
    for (const ephemeral of [true, false]) {
      const admitted = vi.fn();
      const authenticator = new RunnerAuthenticator({
        issuancePrivateKey: generateKeyPairSync("ed25519").privateKey,
        temporaryRunnerAdmitted: admitted,
        store: {
          company: withoutCompany(),
          authenticateRunnerConnection: async () => ({
            ...enrolled,
            ephemeral,
            personalRemoteAccessGeneration: null,
          }),
          runnerForAuthentication: async () => enrolled,
        } as never,
      });
      const { challenge, proof } = proofFor(authenticator);
      await authenticator.authenticate(challenge, proof);
      expect(admitted.mock.calls).toEqual(
        ephemeral ? [[runnerId, enrolled.connectionGeneration]] : [],
      );
    }
  });

  it("says a retired identity apart from every other refusal", async () => {
    const authenticator = authenticatorFor({ ...enrolled, revokedAt: new Date() });
    const { challenge, proof } = proofFor(authenticator);

    // The one answer a Runner must not retry, and the only one the computer
    // supervising it clears its slot on — so it carries a discriminator rather
    // than prose a reader would have to match.
    await expect(authenticator.authenticate(challenge, proof)).rejects.toMatchObject({
      message: "Runner identity was revoked",
      reason: "runner-identity-revoked",
    });
  });

  it("tells an unknown or mismatched identity nothing beyond that it failed", async () => {
    for (const runner of [null, { ...enrolled, runnerKind: "managed" }]) {
      const authenticator = authenticatorFor(runner);
      const { challenge, proof } = proofFor(authenticator);
      const refusal = await authenticator
        .authenticate(challenge, proof)
        .then(() => undefined)
        .catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(OpensteerError);
      expect(refusal).toMatchObject({
        code: "unauthorized",
        message: "Runner authentication failed",
      });
      // No discriminator: an unauthenticated caller learns only that it failed,
      // and nothing downstream may read this as a revocation.
      expect((refusal as OpensteerError).reason).toBeUndefined();
    }
  });
});
