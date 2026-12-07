import { z } from "zod";
import type { SignedTokenService } from "../identity/host-keys.js";

import {
  RunCapabilityScopeSchema,
  RunCapabilityTokenService,
  type RunCapabilityBindingAuthorizer,
  type RunCapabilityClaims,
} from "./run-capability.js";

export const ToolExposureModeSchema = z.enum(["deferred-proxy"]);
export type ToolExposureMode = z.infer<typeof ToolExposureModeSchema>;

const RunToolCapabilitiesClaimSchema = z.strictObject({
  tabs: z.boolean(),
  pages: z.boolean(),
  computerUse: z.boolean(),
  apps: z.boolean(),
});

const RunToolTokenScopeSchema = RunCapabilityScopeSchema.extend({
  toolExposure: ToolExposureModeSchema.optional(),
  capabilities: RunToolCapabilitiesClaimSchema.optional(),
  personalContext: z.boolean().optional(),
});
export type RunToolTokenScope = z.infer<typeof RunToolTokenScopeSchema>;
export type RunToolScope = RunCapabilityClaims<"opensteer-run-tools", RunToolTokenScope>;

export class RunToolTokenService extends RunCapabilityTokenService<
  "opensteer-run-tools",
  RunToolTokenScope
> {
  constructor(options: {
    readonly authorizer: RunCapabilityBindingAuthorizer;
    readonly lifetimeSeconds?: number;
    readonly tokens: SignedTokenService;
  }) {
    super({
      ...options,
      audience: "opensteer-run-tools",
      scopeSchema: RunToolTokenScopeSchema,
    });
  }
}
