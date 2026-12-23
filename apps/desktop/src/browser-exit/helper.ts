import { request } from "node:http";
import { lstat } from "node:fs/promises";
import { z } from "zod";
import { ExitKey } from "@opensteer/control-plane-protocol/browser-exit";

const effective = z.object({
  peerPublicKey: ExitKey,
  peerEndpoint: z.string().nullable(),
  exitTunnelIpv4: z.string(),
  clientTunnelIpv4: z.string(),
  dnsListenAddr: z.string(),
  ipv6Mode: z.string(),
  leaseRemainingMs: z.number().nonnegative(),
});
const ok = z.object({ v: z.literal(1) });
const answers = {
  status: ok.extend({
    state: z.enum(["idle", "starting", "up", "degraded", "blocked", "stopping", "removing"]),
    binarySha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .optional(),
    ownerBound: z.boolean().optional(),
    leaseSupported: z.boolean().optional(),
    keyRemovalSupported: z.boolean().optional(),
    keyRemovalPending: z.boolean(),
    whyNot: z.string().nullable(),
    tunnelUp: z.boolean(),
    publicKey: ExitKey.nullable(),
    target: z.object({ active: z.boolean(), effective: effective.nullable() }).optional(),
    safety: z
      .object({ failClosed: z.boolean(), antiLanActive: z.boolean(), rulesVerified: z.boolean() })
      .optional(),
  }),
  show: ok.extend({ exists: z.boolean(), publicKey: ExitKey.nullable() }),
  key: ok.extend({ publicKey: ExitKey, ownerBound: z.literal(true) }),
  target: ok.extend({ applied: z.literal(true), effective }),
  "target/remove": ok.extend({ removed: z.literal(true) }),
  "key/remove": ok.extend({ removed: z.literal(true) }),
  cleanup: ok.extend({ cleaned: z.literal(true) }),
  stop: ok.extend({ stopped: z.literal(true), cleaned: z.literal(true) }),
};
export type Operation = keyof typeof answers;
/** Only an explicit refusal by the helper releases a pending local binding. */
export class HelperOwnerConflict extends Error {}
/** Raised when a live helper explicitly refuses key erasure because rollback verification failed. */
export class HelperCleanupFailed extends Error {}

export type HelperCall = <K extends Operation>(
  op: K,
  body?: object,
) => Promise<z.infer<(typeof answers)[K]>>;
export function parseHelperReply<K extends Operation>(
  op: K,
  code: number,
  body: unknown,
): z.infer<(typeof answers)[K]> {
  if (code !== 200) {
    const reason = ok
      .extend({
        error: z.enum([
          "already_enrolled",
          "wrong_owner",
          "no_key",
          "vpn_conflict",
          "cleanup_failed",
          "forbidden",
          "bad_request",
        ]),
      })
      .safeParse(body);
    if (!reason.success) throw new Error("helper_unavailable");
    const { error } = reason.data;
    if (error === "wrong_owner" || error === "already_enrolled")
      throw new HelperOwnerConflict(error);
    if (error === "cleanup_failed") throw new HelperCleanupFailed(error);
    throw new Error(error);
  }
  const answer = answers[op].safeParse(body);
  if (!answer.success) throw new Error("helper_incompatible");
  return answer.data as z.infer<(typeof answers)[K]>;
}

const socketPath = "/var/run/opensteer/home-exit.sock";
export const callHelper: HelperCall = async (op, body = {}) => {
  const [directory, socket] = await Promise.all([lstat("/var/run/opensteer"), lstat(socketPath)]);
  if (
    !directory.isDirectory() ||
    directory.uid !== 0 ||
    (directory.mode & 0o022) !== 0 ||
    !socket.isSocket() ||
    socket.uid !== 0
  )
    throw new Error("helper_unavailable");
  const get = op === "status" || op === "show";
  const answer = await new Promise<{ code: number; data: unknown }>((resolve, reject) => {
    const fail = () => reject(new Error("helper_unavailable"));
    const req = request(
      {
        socketPath,
        agent: false,
        path: "/v1/" + (op === "show" ? "key" : op),
        method: get ? "GET" : "POST",
        signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/json" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("error", fail);
        res.on("data", (data: Buffer) => {
          size += data.length;
          if (size > 65536) {
            res.destroy();
            fail();
            return;
          }
          chunks.push(data);
        });
        res.on("end", () => {
          try {
            resolve({
              code: res.statusCode ?? 500,
              data: JSON.parse(Buffer.concat(chunks).toString()),
            });
          } catch {
            fail();
          }
        });
      },
    );
    req.on("error", fail);
    req.end(get ? undefined : JSON.stringify(body));
  });
  return parseHelperReply(op, answer.code, answer.data);
};
