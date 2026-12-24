import { z } from "zod";
import { IphoneScreenAttachCommandSchema, hostApi } from "@opensteer/protocol";

export type IphoneScreenAttachInput = Omit<
  z.input<typeof IphoneScreenAttachCommandSchema>,
  "type" | "idempotencyKey"
> & { readonly idempotencyKey?: string };

export const clientCommandSchema = hostApi["commands.dispatch"].payload;
type WireCommand = z.input<typeof clientCommandSchema>;
type RequestDecisionCommand = Extract<
  WireCommand,
  {
    type: "request.respond" | "browser.sign-in.respond" | "browser.password-sign-in.respond";
  }
>;

/** v64 accepts older envelopes. Every new app command must carry the reviewed revision. */
export type ClientCommandInput =
  | Exclude<WireCommand, RequestDecisionCommand>
  | (RequestDecisionCommand & { readonly expectedRevision: string });
