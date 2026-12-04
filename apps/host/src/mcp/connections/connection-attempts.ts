import type {
  AgentConnectionAttempt,
  AgentConnectionAttemptReason,
  AgentConnectionRoute,
} from "@opensteer/protocol";
import { createHmac, randomBytes, randomUUID } from "node:crypto";

const maximumEntries = 64;
const attemptTtlMs = 15 * 60_000;
const collapseWindowMs = 10_000;
const signInWindowMs = 2 * 60_000;

interface StoredAttempt {
  readonly id: string;
  readonly addressHash: string;
  atMs: number;
  readonly route: AgentConnectionRoute;
  readonly reason: AgentConnectionAttemptReason;
  readonly agent: string | null;
  signInStartedAtMs: number | null;
}

const userAgentMatchers: readonly { readonly pattern: RegExp; readonly agent: string }[] = [
  { pattern: /\bclaude-code\b/iu, agent: "claude-code" },
  { pattern: /\bclaude\b/iu, agent: "claude" },
  { pattern: /\bchatgpt\b/iu, agent: "chatgpt" },
  { pattern: /\bcodex\b/iu, agent: "codex" },
  { pattern: /\bcursor\b/iu, agent: "cursor" },
  { pattern: /\bopencode\b/iu, agent: "opencode" },
  { pattern: /\bgemini[- ]?cli\b/iu, agent: "gemini-cli" },
  { pattern: /\bvs\s?code\b/iu, agent: "vscode" },
  { pattern: /\bzed\b/iu, agent: "zed" },
  { pattern: /\bdevin\b/iu, agent: "devin-local" },
  { pattern: /\bgrok\b/iu, agent: "grok" },
  { pattern: /\bperplexity\b/iu, agent: "perplexity" },
  { pattern: /\bmistral\b/iu, agent: "mistral" },
];

/** Maps a User-Agent header to an allowlisted guide id, or null; never returns raw UA text. */
export function detectAttemptAgent(userAgent: string | undefined): string | null {
  if (!userAgent) return null;
  const bounded = userAgent.slice(0, 512);
  for (const matcher of userAgentMatchers) {
    if (matcher.pattern.test(bounded)) return matcher.agent;
  }
  return null;
}

/**
 * Bounded in-memory ring of recent failed MCP requests on this Home, kept only for Connect
 * setup diagnostics (e.g., surfacing when a client hits `/mcp` with no auth and never starts
 * OAuth). Client addresses are HMAC-keyed with a process-random secret and never listed.
 */
export class ConnectionAttemptLog {
  readonly #key = randomBytes(32);
  readonly #now: () => number;
  readonly #entries: StoredAttempt[] = [];

  constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  #hash(address: string): string {
    return createHmac("sha256", this.#key).update(address).digest("base64url");
  }

  #prune(now: number): void {
    const cutoff = now - attemptTtlMs;
    while (this.#entries.length > 0 && this.#entries[0]!.atMs <= cutoff) {
      this.#entries.shift();
    }
  }

  record(input: {
    readonly address: string;
    readonly userAgent: string | undefined;
    readonly route: AgentConnectionRoute;
    readonly reason: AgentConnectionAttemptReason;
  }): void {
    const now = this.#now();
    this.#prune(now);
    const addressHash = this.#hash(input.address);
    const agent = detectAttemptAgent(input.userAgent);
    for (let index = this.#entries.length - 1; index >= 0; index -= 1) {
      const existing = this.#entries[index]!;
      if (now - existing.atMs > collapseWindowMs) break;
      if (
        existing.addressHash === addressHash &&
        existing.route === input.route &&
        existing.reason === input.reason &&
        existing.agent === agent &&
        existing.signInStartedAtMs === null
      ) {
        existing.atMs = now;
        // Keep entries strictly monotonic in `atMs` so `#prune` and reverse-scan early breaks remain exact.
        this.#entries.splice(index, 1);
        this.#entries.push(existing);
        return;
      }
    }
    this.#entries.push({
      id: `mca_${randomUUID()}`,
      addressHash,
      atMs: now,
      route: input.route,
      reason: input.reason,
      agent,
      signInStartedAtMs: null,
    });
    while (this.#entries.length > maximumEntries) {
      this.#entries.shift();
    }
  }

  signInStarted(address: string): void {
    const now = this.#now();
    this.#prune(now);
    const addressHash = this.#hash(address);
    for (let index = this.#entries.length - 1; index >= 0; index -= 1) {
      const entry = this.#entries[index]!;
      if (now - entry.atMs > signInWindowMs) break;
      if (entry.addressHash === addressHash && entry.signInStartedAtMs === null) {
        entry.signInStartedAtMs = now;
        return;
      }
    }
  }

  list(since?: Date): readonly AgentConnectionAttempt[] {
    const now = this.#now();
    this.#prune(now);
    const sinceMs = since?.getTime();
    const out: AgentConnectionAttempt[] = [];
    for (let index = this.#entries.length - 1; index >= 0; index -= 1) {
      const entry = this.#entries[index]!;
      if (sinceMs !== undefined && entry.atMs < sinceMs) continue;
      out.push({
        id: entry.id,
        at: new Date(entry.atMs).toISOString(),
        route: entry.route,
        reason: entry.reason,
        agent: entry.agent,
        signInStartedAt:
          entry.signInStartedAtMs === null ? null : new Date(entry.signInStartedAtMs).toISOString(),
      });
    }
    return out;
  }

  clear(): void {
    this.#entries.length = 0;
  }
}
