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
    type:
      | "request.respond"
      | "request.command.approve"
      | "browser.sign-in.respond"
      | "browser.password-sign-in.respond";
  }
>;

/** A revision the person could answer on a mounted card. No extra field on the wire. */
export type AnswerRevision = string & { readonly answerRevision: unique symbol };

/** v64 accepts older envelopes. Every new app command must carry the reviewed revision. */
export type ClientCommandInput =
  | Exclude<WireCommand, RequestDecisionCommand>
  | (RequestDecisionCommand & { readonly expectedRevision: AnswerRevision });
