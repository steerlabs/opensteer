import { z } from "zod";

export const browserExit = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("proxy"), endpointId: z.string(), country: z.string() }),
  z.strictObject({ kind: z.literal("device"), deviceId: z.string() }),
]);
export type BrowserExit = z.infer<typeof browserExit>;

const login = z
  .strictObject({ proxy: z.string(), username: z.string(), password: z.string() })
  .optional();
const browser = z.string();
const device = z.string();
const allocation = z.string();
const who = z.string();
// An operation can be planned before its transaction assigns the order.
const order = z
  .string()
  .refine((value) => /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n)
  .optional();

export const controllerBodies = {
  "/first": z
    .strictObject({
      browser,
      allocation,
      who: who.optional(),
      agentWho: z.string().optional(),
      login,
      order,
    })
    .refine((body) => (body.who !== undefined) !== (body.agentWho !== undefined)),
  "/open": z.strictObject({
    browser,
    who,
    login,
    order,
    watch: z.literal(true).optional(),
    tab: z.string().optional(),
  }),
  "/agent": z.strictObject({ browser, who: who.optional(), login, order }),
  "/end": z.strictObject({ browser, who: who.nullable(), order }),
  "/close": z.strictObject({ browser, allocation }),
  "/device": z.strictObject({ device, owner: z.string(), publicKey: z.string() }),
  "/device/remove": z.strictObject({ device }),
  "/device/beat": z.strictObject({
    device,
    publicIp: z.string().optional(),
    ipv6: z.boolean().optional(),
    tz: z.string().optional(),
  }),
  "/exit/read": z.strictObject({ browser }),
  "/exit": z
    .strictObject({
      browser,
      exit: browserExit,
      applyNow: z.literal(true).optional(),
      ifVersion: z.int().nonnegative().optional(),
    })
    .refine((body) => !body.applyNow || body.ifVersion !== undefined),
};

type Bodies = typeof controllerBodies;
export type ControllerRequest = {
  [Path in keyof Bodies]: { path: Path; body: z.infer<Bodies[Path]> };
}[keyof Bodies];

export type BrowserControllerPort = (
  request: ControllerRequest,
  signal?: AbortSignal,
) => Promise<unknown>;
