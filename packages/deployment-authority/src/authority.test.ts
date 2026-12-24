import { createHash, generateKeyPairSync, sign, webcrypto, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  HostDiscoveryDocumentSchema,
  HostDiscoveryEnvelopeSchema,
  PersonalHostAccessAuthoritySchema,
  PersonalHostAccountAuthoritySchema,
  PersonalHostAccessRouteDocumentSchema,
  isNetworkedPersonalAuthority,
  PersonalHostAccessRouteEnvelopeSchema,
  HostDescriptorSchema,
  apiCurrentQueryParameter,
  apiVersionForHost,
  apiVersionHeaders,
  apiVersionQueryParameter,
  servedApiVersions,
  setApiVersionQuery,
  hostApiCompatibility,
  hostApiCurrentHeader,
  hostApiVersion,
  hostApiVersionHeader,
  minimumHostApiVersion,
  minimumServedApiVersion,
  negotiatedHostApiVersion,
  statesApiVersion,
  hostDiscoverySigningBytes,
  knownHostCapabilities,
  hostAuthorityIdentityMatches,
  isSameHost,
  personalHostAccessRouteEnvelopeSha256,
  personalHostAccessRouteSigningBytes,
  sameDiscoveryDocument,
  verifyHostDiscoveryEnvelope,
  verifyPersonalHostAccessRouteEnvelope,
  type HostDiscoveryDocument,
  type HostDiscoveryEnvelope,
  type PersonalHostAccessRouteEnvelope,
} from "./index.js";

const fixedAuthority = PersonalHostAccessAuthoritySchema.parse({
  canonicalOrigin: "http://127.0.0.1:4310",
  deploymentId: "dep_11111111-1111-4111-8111-111111111111",
  hostInstanceId: "hst_22222222-2222-4222-8222-222222222222",
  hostKey: { algorithm: "Ed25519" },
  deploymentShape: {
    kind: "personal" as const,
  },
});

const fixedRoute = PersonalHostAccessRouteDocumentSchema.parse({
  authority: fixedAuthority,
  documentVersion: 2,
  purpose: "opensteer-personal-access-route",
  route: {
    generation: 9,
    kind: "connect",
    origin: "https://connect-fixture.opensteer.test",
  },
});

describe("signing corpus", () => {
  it("keeps the complete Host discovery signing bytes byte-identical", () => {
    expect(new TextDecoder().decode(hostDiscoverySigningBytes(fixedAuthority))).toBe(
      'opensteer-host-discovery-v4\0{"canonicalOrigin":"http://127.0.0.1:4310","deploymentId":"dep_11111111-1111-4111-8111-111111111111","hostInstanceId":"hst_22222222-2222-4222-8222-222222222222","hostKey":{"algorithm":"Ed25519"},"deploymentShape":{"kind":"personal"}}',
    );
  });

  it("rejects a discovery shape containing both backing field names", () => {
    expect(() =>
      HostDiscoveryDocumentSchema.parse({
        ...fixedAuthority,
        deploymentShape: {
          backing: "local-directory",
          kind: "personal",
        },
      }),
    ).toThrow();
  });

  it("keeps the complete Personal access-route signing bytes byte-identical", () => {
    expect(new TextDecoder().decode(personalHostAccessRouteSigningBytes(fixedRoute))).toBe(
      'opensteer-personal-access-route-v4\0{"authority":{"canonicalOrigin":"http://127.0.0.1:4310","deploymentId":"dep_11111111-1111-4111-8111-111111111111","hostInstanceId":"hst_22222222-2222-4222-8222-222222222222","hostKey":{"algorithm":"Ed25519"},"deploymentShape":{"kind":"personal"}},"documentVersion":2,"purpose":"opensteer-personal-access-route","route":{"generation":9,"kind":"connect","origin":"https://connect-fixture.opensteer.test"}}',
    );
  });

  it("keeps the Personal access-route envelope digest byte-identical", () => {
    const envelope = PersonalHostAccessRouteEnvelopeSchema.parse({
      document: fixedRoute,
      publicKey: { algorithm: "Ed25519", spki: "A".repeat(59) },
      schemaVersion: 1,
      signature: "B".repeat(86),
    });
    expect(personalHostAccessRouteEnvelopeSha256(envelope)).toBe(
      "zgohczIgWVr_LQ4hvMl79ZLU1vAcG3sM80zNYM-liFA",
    );
    expect(
      personalHostAccessRouteEnvelopeSha256({
        signature: envelope.signature,
        schemaVersion: envelope.schemaVersion,
        publicKey: envelope.publicKey,
        document: envelope.document,
      }),
    ).toBe("zgohczIgWVr_LQ4hvMl79ZLU1vAcG3sM80zNYM-liFA");
  });

  it("agrees with Web Crypto, which is what a Host and an Account already ran", async () => {
    // The digest moved off `crypto.subtle` so it can run on a phone, where
    // Hermes has no Web Crypto at all. The grants already issued pin these
    // bytes, so the replacement is only correct if it is the same hash of the
    // same input — which is what this compares, through the one function that
    // still knows how the input is built.
    const envelope = PersonalHostAccessRouteEnvelopeSchema.parse({
      document: fixedRoute,
      publicKey: { algorithm: "Ed25519", spki: "A".repeat(59) },
      schemaVersion: 1,
      signature: "B".repeat(86),
    });
    const preimage = preimageOf(envelope);
    const node = new Uint8Array(createHash("sha256").update(preimage).digest());
    const subtle = new Uint8Array(await webcrypto.subtle.digest("SHA-256", preimage));

    expect(node).toEqual(subtle);
    expect(personalHostAccessRouteEnvelopeSha256(envelope)).toBe(
      Buffer.from(node).toString("base64url"),
    );
  });
});

/**
 * The exact bytes the digest is taken over, spelled out independently of the
 * implementation so the comparison above is a check rather than a tautology.
 */
function preimageOf(envelope: PersonalHostAccessRouteEnvelope): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    `opensteer-personal-access-route-envelope-v4\0${JSON.stringify({
      document: {
        authority: {
          canonicalOrigin: envelope.document.authority.canonicalOrigin,
          deploymentId: envelope.document.authority.deploymentId,
          hostInstanceId: envelope.document.authority.hostInstanceId,
          hostKey: { algorithm: envelope.document.authority.hostKey.algorithm },
          deploymentShape: envelope.document.authority.deploymentShape,
        },
        documentVersion: envelope.document.documentVersion,
        purpose: envelope.document.purpose,
        route: {
          generation: envelope.document.route.generation,
          kind: envelope.document.route.kind,
          origin: envelope.document.route.origin,
        },
      },
      publicKey: {
        algorithm: envelope.publicKey.algorithm,
        spki: envelope.publicKey.spki,
      },
      schemaVersion: envelope.schemaVersion,
      signature: envelope.signature,
    })}`,
  );
}

describe("Personal Host access authority", () => {
  it.each([
    { canonicalOrigin: "http://personal.example.test" },
    { canonicalOrigin: "http://127.0.0.1" },
    { canonicalOrigin: "http://192.168.1.2:4310" },
    {
      deploymentShape: {
        kind: "team" as const,
      },
    },
  ])("rejects a non-Personal canonical authority %#", (override) => {
    expect(
      PersonalHostAccessAuthoritySchema.safeParse({ ...fixedAuthority, ...override }).success,
    ).toBe(false);
  });

  it("links a Mac Home at loopback and a Home on its own server at its HTTPS origin", () => {
    const networked = { ...fixedAuthority, canonicalOrigin: "https://home.example.test" };
    expect(PersonalHostAccountAuthoritySchema.safeParse(fixedAuthority).success).toBe(true);
    expect(PersonalHostAccountAuthoritySchema.safeParse(networked).success).toBe(true);
    expect(isNetworkedPersonalAuthority(networked)).toBe(true);
    expect(isNetworkedPersonalAuthority(fixedAuthority)).toBe(false);
    // A Cloud Computer's Home has a Connect route too: every main computer is reached at one.
    expect(PersonalHostAccessAuthoritySchema.safeParse(networked).success).toBe(true);
    for (const override of [
      { canonicalOrigin: "http://home.example.test" },
      { canonicalOrigin: "https://127.0.0.1:4310" },
      { canonicalOrigin: "http://127.0.0.1" },
      { canonicalOrigin: "https://team.example.test", deploymentShape: { kind: "team" as const } },
    ])
      expect(
        PersonalHostAccountAuthoritySchema.safeParse({ ...fixedAuthority, ...override }).success,
      ).toBe(false);
  });

  it("rejects a non-HTTPS or canonical-equivalent access route", () => {
    expect(
      PersonalHostAccessRouteDocumentSchema.safeParse({
        ...fixedRoute,
        route: {
          ...fixedRoute.route,
          origin: fixedRoute.authority.canonicalOrigin,
        },
      }).success,
    ).toBe(false);
  });
});

describe("authority equality and Host identity", () => {
  const current = HostDiscoveryDocumentSchema.parse(fixedAuthority);

  it("includes Host identity in authority equality", () => {
    const hostChanged = HostDiscoveryDocumentSchema.parse({
      ...current,
      hostInstanceId: "hst_33333333-3333-4333-8333-333333333333",
    });
    expect(sameDiscoveryDocument(current, hostChanged)).toBe(false);
  });

  it("matches the flattened authority identity used by credentials and directory rows", () => {
    const fingerprint = `sha256:${"a".repeat(43)}`;
    expect(
      hostAuthorityIdentityMatches(current, fingerprint, {
        canonicalOrigin: current.canonicalOrigin,
        deploymentId: current.deploymentId,
        hostInstanceId: current.hostInstanceId,
        hostKeyFingerprint: fingerprint,
      }),
    ).toBe(true);
    expect(
      hostAuthorityIdentityMatches(current, fingerprint, {
        canonicalOrigin: current.canonicalOrigin,
        deploymentId: current.deploymentId,
        hostInstanceId: current.hostInstanceId,
        hostKeyFingerprint: `sha256:${"b".repeat(43)}`,
      }),
    ).toBe(false);
  });
});

describe("Ed25519 envelope verification", () => {
  it("verifies Host discovery and rejects document, signature, and key tampering", () => {
    const fixture = signedFixture();
    expect(verifyHostDiscoveryEnvelope(fixture.discovery)).toEqual(fixture.discovery.document);
    expect(() =>
      verifyHostDiscoveryEnvelope({
        ...fixture.discovery,
        document: { ...fixture.discovery.document, canonicalOrigin: "http://localhost:4310" },
      }),
    ).toThrow("signature is invalid");
    expect(() =>
      verifyHostDiscoveryEnvelope({ ...fixture.discovery, signature: "A".repeat(86) }),
    ).toThrow("signature is invalid");
    expect(() =>
      verifyHostDiscoveryEnvelope({
        ...fixture.discovery,
        publicKey: { algorithm: "Ed25519", spki: fixture.wrongSpki },
      }),
    ).toThrow("signature is invalid");
    expect(
      isSameHost(fixture.discovery, {
        ...fixture.discovery,
        signature: "A".repeat(86),
      }),
    ).toBe(true);
    expect(
      isSameHost(fixture.discovery, {
        ...fixture.discovery,
        publicKey: { algorithm: "Ed25519", spki: fixture.wrongSpki },
      }),
    ).toBe(false);
  });

  it("verifies a Personal route and rejects document, signature, and key tampering", () => {
    const fixture = signedFixture();
    expect(verifyPersonalHostAccessRouteEnvelope(fixture.route)).toEqual(fixture.route);
    expect(() =>
      verifyPersonalHostAccessRouteEnvelope({
        ...fixture.route,
        document: {
          ...fixture.route.document,
          route: { ...fixture.route.document.route, generation: 2 },
        },
      }),
    ).toThrow("signature is invalid");
    expect(() =>
      verifyPersonalHostAccessRouteEnvelope({ ...fixture.route, signature: "A".repeat(86) }),
    ).toThrow("signature is invalid");
    expect(() =>
      verifyPersonalHostAccessRouteEnvelope({
        ...fixture.route,
        publicKey: { algorithm: "Ed25519", spki: fixture.wrongSpki },
      }),
    ).toThrow("signature is invalid");
  });
});

describe("Host descriptor", () => {
  it("reads a later Host's added field rather than failing the parse", () => {
    const { discovery } = signedFixture();

    expect(
      HostDescriptorSchema.parse({
        kind: "personal",
        apiVersion: hostApiVersion,
        authority: discovery,
        bootstrapMethods: [],
        capabilities: [],
        somethingAddedLater: true,
      }),
    ).not.toHaveProperty("somethingAddedLater");
  });

  it("attaches to any Host whose window overlaps, and names the side that is behind", () => {
    const { discovery } = signedFixture();
    const descriptor = {
      kind: "personal",
      apiVersion: minimumHostApiVersion,
      currentApiVersion: hostApiVersion,
      authority: discovery,
      bootstrapMethods: [],
      capabilities: [],
    };

    expect(hostApiCompatibility(descriptor)).toBe("compatible");
    // A newer Host that still serves this tree's version.
    expect(hostApiCompatibility({ ...descriptor, currentApiVersion: hostApiVersion + 3 })).toBe(
      "compatible",
    );
    // A legacy Home states a single version, accepted anywhere in the app’s window.
    const { currentApiVersion: _current, ...legacy } = descriptor;
    expect(hostApiCompatibility({ ...legacy, apiVersion: hostApiVersion })).toBe("compatible");
    expect(hostApiCompatibility({ ...legacy, apiVersion: minimumHostApiVersion })).toBe(
      "compatible",
    );
    expect(hostApiCompatibility({ ...descriptor, apiVersion: hostApiVersion + 1 })).toBe(
      "client-too-old",
    );
    for (const olderHostApiVersion of Array.from(
      { length: minimumHostApiVersion - 1 },
      (_, index) => index + 1,
    )) {
      expect(
        hostApiCompatibility({
          ...legacy,
          apiVersion: olderHostApiVersion,
        }),
      ).toBe("host-too-old");
    }
    expect(hostApiCompatibility({ authority: discovery, bootstrapMethods: [] })).toBe(
      "host-too-old",
    );
  });

  it.each([
    [79, 80, "compatible", 80],
    [81, 83, "compatible", 82],
    [78, 79, "host-too-old", null],
    [83, 84, "client-too-old", null],
  ] as const)("agrees with a Home serving %i through %i", (minimum, current, result, version) => {
    const app = { minimum: 80, current: 82 };
    const descriptor = { kind: "personal", apiVersion: minimum, currentApiVersion: current };
    expect(hostApiCompatibility(descriptor, app)).toBe(result);
    expect(negotiatedHostApiVersion(apiVersionHeaders(app), { minimum, current })).toBe(version);
  });

  it("answers an API 80 app from this Home, and asks an API 80 Home to update", () => {
    // Keep the actual header names and numbers independent of this build, so a change on both
    // ends cannot mask a break.
    const released = { "x-opensteer-api-version": "80", "x-opensteer-api-current": "80" };
    expect(negotiatedHostApiVersion(released)).toBe(80);
    const releasedHome = { kind: "personal", apiVersion: 80, currentApiVersion: 80 };
    expect(hostApiCompatibility(releasedHome)).toBe("host-too-old");
    const thisHome = { kind: "personal", apiVersion: 80, currentApiVersion: 81 };
    expect(servedApiVersions).toEqual({ minimum: 80, current: 81 });
    expect(hostApiCompatibility(thisHome, { minimum: 80, current: 80 })).toBe("compatible");
    expect(hostApiCompatibility(thisHome)).toBe("compatible");
    expect(apiVersionHeaders()).toEqual({
      "x-opensteer-api-version": "81",
      "x-opensteer-api-current": "81",
    });
  });

  it("pins attach to the lower current version and defaults to this build without a descriptor", () => {
    expect(apiVersionForHost(hostApiVersion - 1)).toBe(hostApiVersion - 1);
    expect(apiVersionForHost(hostApiVersion + 1)).toBe(hostApiVersion);
    expect(apiVersionForHost()).toBe(hostApiVersion);
  });

  it("keeps an explicit version pinned even inside a wider window", () => {
    const serves = { minimum: 79, current: 81 };
    const app = (version: number) => negotiatedHostApiVersion(apiVersionHeaders(version), serves);
    expect([78, 79, 80, 81, 82].map(app)).toEqual([null, 79, 80, 81, null]);
  });

  it("states the same window on WebSocket upgrades and HTTP requests", () => {
    const { searchParams } = setApiVersionQuery(new URL("wss://example.org/v1/realtime"));
    expect(searchParams.get(apiVersionQueryParameter)).toBe(String(minimumHostApiVersion));
    expect(searchParams.get(apiCurrentQueryParameter)).toBe(String(hostApiVersion));
  });

  it("serves a personal caller the lower current version while the windows overlap", () => {
    const own = apiVersionHeaders();
    expect(own).toEqual({
      [hostApiVersionHeader]: String(minimumHostApiVersion),
      [hostApiCurrentHeader]: String(hostApiVersion),
    });
    expect(negotiatedHostApiVersion(own)).toBe(hostApiVersion);
    expect(
      negotiatedHostApiVersion({
        [hostApiVersionHeader]: String(minimumServedApiVersion - 1),
        [hostApiCurrentHeader]: String(minimumServedApiVersion - 1),
      }),
    ).toBeNull();
    expect(
      negotiatedHostApiVersion({
        [hostApiVersionHeader]: String(minimumHostApiVersion),
        [hostApiCurrentHeader]: String(hostApiVersion + 4),
      }),
    ).toBe(hostApiVersion);
    // A caller from before the window states one exact version.
    expect(negotiatedHostApiVersion({ [hostApiVersionHeader]: String(hostApiVersion) })).toBe(
      hostApiVersion,
    );
    for (const refused of [
      {},
      { [hostApiVersionHeader]: String(minimumServedApiVersion - 1) },
      { [hostApiVersionHeader]: String(hostApiVersion + 1) },
      { [hostApiVersionHeader]: String(hostApiVersion), [hostApiCurrentHeader]: "soon" },
      {
        [hostApiVersionHeader]: String(hostApiVersion),
        [hostApiCurrentHeader]: String(hostApiVersion - 1),
      },
      { [hostApiVersionHeader]: ["58", "58"] },
    ])
      expect(negotiatedHostApiVersion(refused), JSON.stringify(refused)).toBeNull();
    expect(statesApiVersion(own)).toBe(true);
    expect(statesApiVersion({})).toBe(false);
  });

  it("keeps the capability names it knows and drops the ones it does not", () => {
    expect(
      knownHostCapabilities([
        "native-oauth",
        "invented-later",
        "ownerViewWindows",
        "browser-target-control-v1",
        "native-oauth",
      ]),
    ).toEqual(["native-oauth", "ownerViewWindows", "browser-target-control-v1"]);
  });
});

function signedFixture(): {
  readonly discovery: HostDiscoveryEnvelope;
  readonly route: PersonalHostAccessRouteEnvelope;
  readonly wrongSpki: string;
} {
  const keys = generateKeyPairSync("ed25519");
  const wrongKeys = generateKeyPairSync("ed25519");
  const authority = authorityForKey();
  const discovery = HostDiscoveryEnvelopeSchema.parse({
    document: authority,
    publicKey: { algorithm: "Ed25519", spki: encodedSpki(keys.publicKey) },
    signature: sign(null, hostDiscoverySigningBytes(authority), keys.privateKey).toString(
      "base64url",
    ),
  });
  const routeDocument = PersonalHostAccessRouteDocumentSchema.parse({
    authority,
    documentVersion: 2,
    purpose: "opensteer-personal-access-route",
    route: {
      generation: 1,
      kind: "connect",
      origin: "https://connect-signature.opensteer.test",
    },
  });
  const route = PersonalHostAccessRouteEnvelopeSchema.parse({
    document: routeDocument,
    publicKey: { algorithm: "Ed25519", spki: encodedSpki(keys.publicKey) },
    schemaVersion: 1,
    signature: sign(
      null,
      personalHostAccessRouteSigningBytes(routeDocument),
      keys.privateKey,
    ).toString("base64url"),
  });
  return { discovery, route, wrongSpki: encodedSpki(wrongKeys.publicKey) };
}

function authorityForKey(): HostDiscoveryDocument {
  return PersonalHostAccessAuthoritySchema.parse({
    canonicalOrigin: "http://127.0.0.1:4310",
    deploymentId: "dep_44444444-4444-4444-8444-444444444444",
    hostInstanceId: "hst_55555555-5555-4555-8555-555555555555",
    hostKey: { algorithm: "Ed25519" },
    deploymentShape: {
      kind: "personal" as const,
    },
  });
}

function encodedSpki(publicKey: KeyObject): string {
  return publicKey.export({ format: "der", type: "spki" }).toString("base64url");
}
