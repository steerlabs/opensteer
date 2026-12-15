import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  decodePasskeyRegistration,
  passkeyFlags,
  type PasskeyAuthenticatorAttachment,
  resolveRpId,
  serializeClientData,
  type PasskeyAuthenticatorError,
  type PasskeyAuthenticatorOutcome,
  type PasskeyTransport,
} from "@opensteer/browser-runtime-core/passkeys";
import type { NativePasskeyRequest, NativePasskeys } from "./native-passkeys.js";

const helper = path
  .join(path.dirname(fileURLToPath(import.meta.url)), "passkeys", "opensteer-passkeys.exe")
  .replace(/([\\/])app\.asar([\\/])/u, "$1app.asar.unpacked$2");
const transportFlags = {
  usb: 1,
  nfc: 2,
  ble: 4,
  internal: 16,
  hybrid: 32,
  "smart-card": 64,
} satisfies Record<PasskeyTransport, number>;
const bytes = (max: number) =>
  z
    .base64()
    .min(4)
    .max(Math.ceil(max / 3) * 4)
    .transform((value) => Buffer.from(value, "base64"))
    .refine((value) => value.length > 0 && value.length <= max);
const common = { credentialId: bytes(1023), transport: z.number().int().nonnegative().optional() };
const replySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("created"),
    ...common,
    attestationObject: bytes(1_048_576),
    resident: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal("asserted"),
    ...common,
    authenticatorData: bytes(1_048_576),
    signature: bytes(16_384),
    userHandle: bytes(64).optional(),
  }),
  z.strictObject({
    kind: z.literal("refused"),
    error: z.enum(["NotAllowedError", "InvalidStateError", "NotSupportedError"]),
  }),
]);
const refused = (
  error: PasskeyAuthenticatorError = "NotAllowedError",
): PasskeyAuthenticatorOutcome => ({ kind: "refused", error });

function plan(request: NativePasskeyRequest, clientDataJSON: Uint8Array) {
  const handle = request.window.getNativeWindowHandle();
  if (handle.length !== 8 && handle.length !== 4) throw new Error("Invalid HWND");
  const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE());
  if (!hwnd) throw new Error("Missing HWND");
  const create = request.op === "create" ? request.options : undefined;
  const descriptors =
    request.op === "get" ? request.options.allowCredentials : request.options.excludeCredentials;
  const credentials = descriptors
    .filter((c) => c.type === "public-key")
    .map((c) => ({
      id: Buffer.from(c.id).toString("base64"),
      transports: (c.transports ?? []).reduce((mask, name) => mask | transportFlags[name], 0),
    }));
  // Filtering an unsupported allow list down to zero must never allow all credentials.
  if (request.op === "get" && descriptors.length && !credentials.length) return null;
  const algorithms = create?.pubKeyCredParams
    .filter((p) => p.type === "public-key")
    .map((p) => p.alg);
  if (create && !algorithms?.length) return null;
  return {
    op: request.op,
    hwnd: hwnd.toString(),
    rpId: request.rpId,
    deadline: request.deadline,
    clientDataJSON: Buffer.from(clientDataJSON).toString("base64"),
    credentials,
    userVerification:
      request.op === "get"
        ? request.options.userVerification
        : request.options.authenticatorSelection.userVerification,
    ...(create
      ? {
          rpName: create.rp.name,
          userId: Buffer.from(create.user.id).toString("base64"),
          userName: create.user.name,
          displayName: create.user.displayName,
          algorithms,
          attachment: create.authenticatorSelection.authenticatorAttachment,
          residentKey: create.authenticatorSelection.residentKey,
        }
      : {}),
  };
}

function outcome(
  request: NativePasskeyRequest,
  clientDataJSON: Uint8Array,
  json: string,
): PasskeyAuthenticatorOutcome {
  const result = replySchema.parse(JSON.parse(json));
  if (result.kind === "refused") return result;
  const { credentialId } = result;
  const transport = (Object.keys(transportFlags) as PasskeyTransport[]).find(
    (t) => transportFlags[t] === result.transport,
  );
  const authenticatorAttachment: PasskeyAuthenticatorAttachment = !transport
    ? null
    : transport === "internal"
      ? "platform"
      : "cross-platform";
  const base = { credentialId, clientDataJSON, authenticatorAttachment };
  const decoded =
    result.kind === "created"
      ? decodePasskeyRegistration(result.attestationObject, credentialId)
      : undefined;
  const data = Buffer.from(
    result.kind === "asserted" ? result.authenticatorData : decoded!.authenticatorData,
  );
  const verification =
    request.op === "create"
      ? request.options.authenticatorSelection.userVerification
      : request.options.userVerification;
  if (
    data.length < 37 ||
    !data.subarray(0, 32).equals(createHash("sha256").update(request.rpId).digest()) ||
    !(data[32]! & passkeyFlags.UP) ||
    (verification === "required" && !(data[32]! & passkeyFlags.UV))
  )
    return refused();
  if (request.op === "create" && result.kind === "created" && decoded) {
    const selection = request.options.authenticatorSelection;
    if (
      !request.options.pubKeyCredParams.some(
        (p) => p.type === "public-key" && p.alg === decoded.publicKeyAlgorithm,
      ) ||
      (selection.authenticatorAttachment &&
        authenticatorAttachment &&
        selection.authenticatorAttachment !== authenticatorAttachment) ||
      (selection.residentKey === "required" && result.resident === false)
    )
      return refused();
    return {
      kind: "created",
      ...base,
      ...decoded,
      attestationObject: result.attestationObject,
      discoverable: result.resident ?? (selection.residentKey === "required" ? true : null),
      transports: transport ? [transport] : [],
    };
  }
  if (request.op === "get" && result.kind === "asserted") {
    const allowed = request.options.allowCredentials;
    if (!allowed.length && !result.userHandle) return refused();
    if (
      allowed.length &&
      !allowed.some((c) => c.type === "public-key" && credentialId.equals(c.id))
    )
      return refused();
    return {
      kind: "asserted",
      ...base,
      authenticatorData: data,
      signature: result.signature,
      userHandle: result.userHandle ?? null,
    };
  }
  return refused();
}

/** One helper per ceremony. Only the pipe carries request and response data. */
export class WindowsNativePasskeys implements NativePasskeys {
  readonly #active = new Set<string>();
  readonly #helper: string;
  #available?: boolean;

  constructor(filename = helper) {
    this.#helper = filename;
  }

  available(): boolean {
    try {
      return (this.#available ??=
        spawnSync(this.#helper, ["--probe"], {
          stdio: "ignore",
          timeout: 2_000,
          windowsHide: true,
        }).status === 0);
    } catch {
      return (this.#available = false);
    }
  }

  async perform(
    request: NativePasskeyRequest,
    signal: AbortSignal,
  ): Promise<PasskeyAuthenticatorOutcome> {
    if (signal.aborted) return refused("AbortError");
    if (
      !this.available() ||
      request.window.isDestroyed() ||
      request.deadline <= Date.now() ||
      this.#active.has(request.operationId)
    )
      return refused();
    const rp = resolveRpId(request.origin, request.rpId);
    if ("error" in rp || rp.rpId !== request.rpId) return refused("SecurityError");
    try {
      // Windows hashes exactly the client data we supply. Return those same bytes to the RP.
      const clientDataJSON = serializeClientData({
        type: `webauthn.${request.op}`,
        origin: request.origin,
        challenge: Buffer.from(request.options.challenge).toString("base64url"),
      });
      const input = plan(request, clientDataJSON);
      if (!input) return refused("NotSupportedError");
      this.#active.add(request.operationId);
      return await new Promise<PasskeyAuthenticatorOutcome>((resolve) => {
        let settled = false;
        const child = execFile(
          this.#helper,
          [],
          {
            windowsHide: true,
            encoding: "utf8",
            maxBuffer: 1_500_000,
          },
          (error, stdout) => {
            if (settled) return;
            if (
              error ||
              signal.aborted ||
              request.window.isDestroyed() ||
              Date.now() >= request.deadline
            ) {
              finish(refused());
              return;
            }
            try {
              finish(outcome(request, clientDataJSON, stdout));
            } catch {
              finish(refused());
            }
          },
        );
        const finish = (value: PasskeyAuthenticatorOutcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(watchdog);
          signal.removeEventListener("abort", abort);
          request.window.removeListener("closed", close);
          resolve(value);
        };
        const cancel = (value: PasskeyAuthenticatorOutcome) => {
          if (settled) return;
          finish(value);
          // EOF asks the helper to cancel its own GUID. Bound a stuck OS dialog as well.
          child.stdin?.end();
          const kill = setTimeout(() => child.kill(), 1_000);
          kill.unref();
          child.once("close", () => clearTimeout(kill));
        };
        const abort = () => cancel(refused("AbortError"));
        const close = () => cancel(refused());
        const watchdog = setTimeout(
          close,
          Math.max(0, Math.min(request.deadline - Date.now(), 600_000)),
        );
        signal.addEventListener("abort", abort, { once: true });
        request.window.once("closed", close);
        child.stdin?.on("error", close);
        if (signal.aborted) abort();
        else if (!child.stdin || request.window.isDestroyed() || Date.now() >= request.deadline)
          close();
        else child.stdin.write(JSON.stringify(input) + "\n");
      });
    } catch {
      return refused();
    } finally {
      this.#active.delete(request.operationId);
    }
  }
}
