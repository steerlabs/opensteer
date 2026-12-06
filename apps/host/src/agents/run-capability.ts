import {
  EnvironmentIdSchema,
  GrantIdSchema,
  RunIdSchema,
  RunnerIdSchema,
  ThreadIdSchema,
  UserIdSchema,
  type EnvironmentId,
  type GrantId,
  type RunId,
  type RunnerId,
  type ThreadId,
} from "@opensteer/core";
import { z } from "zod";
import { SignedTokenClaimsSchema, type SignedTokenService } from "../identity/host-keys.js";

// Each use is authorized against the renewable live execution binding.
export const runCapabilityLifetimeSeconds = 24 * 60 * 60;
export const RunCapabilityScopeSchema = z.strictObject({
  pluginDigests: z
    .array(z.string().regex(/^[a-f0-9]{64}$/u))
    .max(128)
    .optional(),
  bindingGeneration: z.number().int().positive(),
  environmentId: EnvironmentIdSchema,
  // Tokens issued before grants existed name none; their Run's grant is found
  // by binding generation, so a Run that survived the upgrade keeps its tools.
  grantId: GrantIdSchema.optional(),
  requestedBy: UserIdSchema,
  runId: RunIdSchema,
  runnerBootId: z.string().min(1).max(255),
  runnerId: RunnerIdSchema,
  threadId: ThreadIdSchema,
});
export type RunCapabilityScope = z.infer<typeof RunCapabilityScopeSchema>;
export interface RunCapabilityBindingAuthorizer {
  assertActiveGrant(input: {
    readonly bindingGeneration: number;
    readonly environmentId: EnvironmentId;
    readonly grantId?: GrantId | undefined;
    readonly requestedBy: RunCapabilityScope["requestedBy"];
    readonly runId: RunId;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
    readonly threadId: ThreadId;
  }): Promise<void | RunCapabilityLineage>;
}
/** Whom the Run works for, from the read that authenticated it. */
export interface RunCapabilityLineage {
  readonly agentConnectionId: string | null;
  readonly taskOriginConnectionId: string | null;
}
export type RunCapabilityClaims<
  Audience extends string,
  Scope extends RunCapabilityScope = RunCapabilityScope,
> = Scope & {
  readonly aud: Audience;
  readonly exp: number;
  readonly iat: number;
  readonly iss: "opensteer-host";
  readonly jti: string;
};

/** A narrowly-audienced bearer capability tied to one live Run binding and its grant. */
export class RunCapabilityTokenService<
  Audience extends string,
  Scope extends RunCapabilityScope = RunCapabilityScope,
> {
  readonly #audience: Audience;
  readonly #authorizer: RunCapabilityBindingAuthorizer;
  readonly #lifetimeSeconds: number;
  readonly #schema: z.ZodType<RunCapabilityClaims<Audience, Scope>>;
  readonly #tokens: SignedTokenService;
  constructor(options: {
    readonly audience: Audience;
    readonly authorizer: RunCapabilityBindingAuthorizer;
    readonly lifetimeSeconds?: number;
    readonly scopeSchema?: z.ZodObject;
    readonly tokens: SignedTokenService;
  }) {
    this.#audience = options.audience;
    this.#authorizer = options.authorizer;
    this.#lifetimeSeconds = options.lifetimeSeconds ?? runCapabilityLifetimeSeconds;
    const baseScope = options.scopeSchema ?? RunCapabilityScopeSchema;
    this.#schema = SignedTokenClaimsSchema.extend({
      ...baseScope.shape,
      aud: z.literal(options.audience),
    }) as z.ZodType<RunCapabilityClaims<Audience, Scope>>;
    this.#tokens = options.tokens;
  }
  issue(input: Scope): string {
    return this.#tokens.issue(
      {
        ...input,
        aud: this.#audience,
      },
      this.#lifetimeSeconds,
    );
  }

  /** How long an issued token lives; the Runner asks for fresh ones at half of it. */
  get lifetimeSeconds(): number {
    return this.#lifetimeSeconds;
  }
  async authenticate(token: string): Promise<RunCapabilityClaims<Audience, Scope>> {
    return (await this.authenticateExecution(token)).claims;
  }
  /** The claims, and the lineage the same authorization read proved. */
  async authenticateExecution(token: string): Promise<{
    readonly claims: RunCapabilityClaims<Audience, Scope>;
    readonly lineage: RunCapabilityLineage | null;
  }> {
    const claims = this.#tokens.verify(token, this.#schema);
    const lineage = await this.#authorizer.assertActiveGrant(claims);
    return { claims, lineage: lineage ?? null };
  }

  /**
   * For a connection authenticated once and kept open: its grant must still
   * stand, but the token that opened it may expire meanwhile. A shell or
   * browser connection lives as long as its Run's authority, not its token.
   */
  async reauthorize(
    claims: RunCapabilityClaims<Audience, Scope>,
  ): Promise<RunCapabilityClaims<Audience, Scope>> {
    await this.#authorizer.assertActiveGrant(claims);
    return claims;
  }
}
