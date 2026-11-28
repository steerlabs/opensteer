import {
  CloudComputerAppHostSuffixSchema,
  CloudComputerIdSchema,
  CloudComputerHostnameSchema,
} from "@opensteer/control-plane-protocol";
import { refused } from "@opensteer/core";
import { z } from "zod";
import {
  confirmProviderAcceptance,
  json,
  RemoteRequestError,
  request,
  type HttpOptions,
} from "./http.js";
import type { Addresses, DnsProvider, PublishDnsWrite } from "./provider.js";

const owner = "Opensteer Cloud Computer";
const taggedOwner = owner + ":";
function writeToken(comment: string | null | undefined) {
  if (!comment?.startsWith(taggedOwner)) return;
  const token = z.uuid().safeParse(comment.slice(taggedOwner.length));
  return token.success ? token.data : undefined;
}
function managed(comment: string | null | undefined) {
  return comment === owner || Boolean(writeToken(comment));
}
const recordSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/u),
  name: z.string(),
  type: z.string(),
  content: z.string(),
  proxied: z.boolean().optional(),
  comment: z.string().nullish(),
});

const listResponse = z.object({
  success: z.literal(true),
  result: z.array(recordSchema),
  result_info: z.object({ total_pages: z.number().int().nonnegative().optional() }).optional(),
});
const savedResponse = z.object({ success: z.literal(true), result: recordSchema });
const deletedResponse = z.object({ success: z.literal(true) });
type RecordEntry = z.infer<typeof recordSchema>;

export interface ManagedDnsZone {
  readonly zoneId: string;
  readonly domain: string;
}

interface CloudflareOptions extends HttpOptions {
  readonly token: string;
  readonly zoneId: string;
  /**
   * The Cloud Computer domain (Account's `OPENSTEER_CLOUD_COMPUTER_DOMAIN`). A zone's token can
   * edit every record in it, and another environment may keep its Cloud Computers in the same
   * zone: only names under this domain (and any configured apps/retiring domains) are ever listed,
   * written or deleted.
   */
  readonly domain: string;
  /** Optional separate apps base domain and zone for `*.<home-label>.<domain>` wildcard records. */
  readonly appsZone?: ManagedDnsZone;
  /** Optional retiring apps domain(s)/zone(s) kept in the managed sweep during a domain cutover. */
  readonly retiringZones?: readonly ManagedDnsZone[];
  readonly baseUrl?: URL;
}

interface ZoneScope {
  readonly zoneId: string;
  readonly domain: string;
  readonly suffix: string;
  readonly recordsUrl: URL;
}

interface DnsTarget {
  readonly name: string;
  readonly scope: ZoneScope;
}

export class CloudflareDns implements DnsProvider {
  readonly #options: CloudflareOptions;
  readonly #homeScope: ZoneScope;
  readonly #appsScope: ZoneScope | undefined;
  readonly #retiringScopes: readonly ZoneScope[];
  readonly #allScopes: readonly ZoneScope[];

  constructor(options: CloudflareOptions) {
    const baseUrl = options.baseUrl ?? new URL("https://api.cloudflare.com/client/v4/");
    const makeScope = (zone: ManagedDnsZone): ZoneScope => {
      if (!CloudComputerHostnameSchema.safeParse(zone.domain).success) {
        throw refused("bad_request", "Invalid Cloud Computer DNS domain");
      }
      return {
        zoneId: zone.zoneId,
        domain: zone.domain,
        suffix: `.${zone.domain}`,
        recordsUrl: new URL(`zones/${encodeURIComponent(zone.zoneId)}/dns_records`, baseUrl),
      };
    };
    this.#options = options;
    this.#homeScope = makeScope({ zoneId: options.zoneId, domain: options.domain });
    this.#appsScope = options.appsZone ? makeScope(options.appsZone) : undefined;
    this.#retiringScopes = (options.retiringZones ?? []).map(makeScope);
    // Most specific domain first so nested domains match their exact scope.
    this.#allScopes = [
      this.#homeScope,
      ...(this.#appsScope ? [this.#appsScope] : []),
      ...this.#retiringScopes,
    ].sort((a, b) => b.suffix.length - a.suffix.length);
  }

  async ensureRecords(
    hostname: string,
    addresses: Addresses,
    signal: AbortSignal,
    check?: () => Promise<void>,
    publish?: PublishDnsWrite,
    appHostSuffix?: string,
  ): Promise<void> {
    const targets = this.#writeTargets(hostname, appHostSuffix);
    // Read existing records sequentially (canonical then wildcard) and fail closed on a foreign
    // conflict at EITHER name before any write.
    const existingByTarget: { target: DnsTarget; existing: RecordEntry[] }[] = [];
    for (const target of targets) {
      existingByTarget.push({ target, existing: await this.#list(target, signal) });
    }
    for (const { existing } of existingByTarget) {
      if (
        existing.some(
          ({ type, comment }) =>
            type === "CNAME" || ((type === "A" || type === "AAAA") && !managed(comment)),
        )
      ) {
        throw refused("conflict", "The Cloud Computer DNS name is already in use");
      }
    }

    // Write canonical name then wildcard sequentially per family, reusing dns-a / dns-aaaa.
    for (const [type, content] of [
      ["A", addresses.ipv4],
      ["AAAA", addresses.ipv6],
    ] as const) {
      for (const { target, existing } of existingByTarget) {
        const matching = existing.filter((record) => record.type === type);
        const current =
          matching.find((record) => sameAddress(type, record.content, content)) ?? matching[0];
        for (const record of matching) {
          if (content === null || record.id !== current?.id) {
            await check?.();
            await this.#delete(target.scope, record.id, signal);
          }
        }
        if (content === null) continue;
        const body = { type, content, name: target.name, ttl: 1, proxied: false, comment: owner };
        if (!current || current.proxied !== false || !sameAddress(type, current.content, content)) {
          await check?.();
          const url = current ? this.#record(target.scope, current.id) : target.scope.recordsUrl;
          const method = current ? "PATCH" : "POST";
          if (publish) {
            await publish(type, async (token) => {
              await confirmProviderAcceptance(
                this.#request(url, savedResponse, signal, method, {
                  ...body,
                  comment: taggedOwner + token,
                }),
              );
            });
          } else {
            await this.#request(url, savedResponse, signal, method, body);
          }
        }
      }
    }
  }

  async observeWrites(hostname: string, signal: AbortSignal, appHostSuffix?: string) {
    const targets = this.#readTargets(hostname, appHostSuffix);
    const tokens: string[] = [];
    for (const target of targets) {
      for (const entry of await this.#list(target, signal)) {
        const token = writeToken(entry.comment);
        if (token) tokens.push(token);
      }
    }
    return tokens;
  }

  async removeRecords(
    hostname: string,
    signal: AbortSignal,
    check?: () => Promise<void>,
    observed?: (token: string) => Promise<void>,
    appHostSuffix?: string,
  ): Promise<void> {
    const targets = this.#removeTargets(hostname, appHostSuffix);
    for (const target of targets) {
      for (const record of await this.#list(target, signal)) {
        if ((record.type === "A" || record.type === "AAAA") && managed(record.comment)) {
          await check?.();
          const token = writeToken(record.comment);
          if (token) await observed?.(token);
          await this.#delete(target.scope, record.id, signal);
        }
      }
    }
  }

  /** A name under the scope's domain on a label boundary: `x.home.example.com`, never `xhome.example.com`. */
  #owns(scope: ZoneScope, baseName: string) {
    return baseName.length > scope.suffix.length && baseName.endsWith(scope.suffix);
  }

  #canonicalTarget(hostname: string): DnsTarget {
    if (!CloudComputerHostnameSchema.safeParse(hostname).success) {
      throw refused("bad_request", "Invalid Cloud Computer DNS name");
    }
    if (!this.#owns(this.#homeScope, hostname)) {
      throw refused("bad_request", "The Cloud Computer DNS name is outside its domain");
    }
    return { name: hostname, scope: this.#homeScope };
  }

  #wildcardTarget(hostname: string, appHostSuffix: string): DnsTarget {
    if (!CloudComputerAppHostSuffixSchema.safeParse(appHostSuffix).success) {
      throw refused("bad_request", "Invalid Cloud Computer app host suffix");
    }
    const homeLabel = hostname.split(".")[0];
    if (!homeLabel || !this.#appsScope) {
      throw refused("bad_request", "The Cloud Computer DNS name is outside its domain");
    }
    // S1: require exact <home-label>.<configured-apps-domain> (no extra labels, never Home domain).
    if (appHostSuffix !== `${homeLabel}.${this.#appsScope.domain}`) {
      throw refused("bad_request", "The Cloud Computer app host suffix does not match its Home");
    }
    return { name: `*.${appHostSuffix}`, scope: this.#appsScope };
  }

  #writeTargets(hostname: string, appHostSuffix?: string): readonly DnsTarget[] {
    const canonical = this.#canonicalTarget(hostname);
    return appHostSuffix === undefined
      ? [canonical]
      : [canonical, this.#wildcardTarget(hostname, appHostSuffix)];
  }

  /**
   * Canonical target plus EVERY managed wildcard name for this Home's `cc-<uuid>` label across
   * EVERY managed zone (apps zone, Home zone, retiring zones), regardless of what desired state
   * says (M3(a)). Used by both withdrawal and write-token observation so a rollback or aborted
   * cutover never orphans a wildcard or leaves a pending write unobserved.
   */
  #allTargetsForHome(hostname: string, appHostSuffix?: string): readonly DnsTarget[] {
    const targets: DnsTarget[] = [this.#canonicalTarget(hostname)];
    const seen = new Set<string>([`${this.#homeScope.zoneId}:${hostname}`]);
    const addWildcard = (suffix: string, scope: ZoneScope) => {
      if (!CloudComputerAppHostSuffixSchema.safeParse(suffix).success) return;
      const name = `*.${suffix}`;
      const key = `${scope.zoneId}:${name}`;
      if (seen.has(key)) return;
      seen.add(key);
      targets.push({ name, scope });
    };
    const label = hostname.split(".")[0] ?? "";
    if (appHostSuffix !== undefined) {
      if (!CloudComputerAppHostSuffixSchema.safeParse(appHostSuffix).success) {
        throw refused("bad_request", "Invalid Cloud Computer app host suffix");
      }
      if (!label || appHostSuffix.split(".")[0] !== label) {
        throw refused("bad_request", "The Cloud Computer app host suffix does not match its Home");
      }
      const matchingScope = this.#allScopes.find(
        (scope) => appHostSuffix === `${label}.${scope.domain}`,
      );
      if (matchingScope) addWildcard(appHostSuffix, matchingScope);
    }
    if (CloudComputerIdSchema.safeParse(label.replace(/^cc-/u, "cc_")).success) {
      // Order: apps zone (if configured), Home zone, retiring zones — every managed scope checked.
      const orderedScopes = [
        ...(this.#appsScope ? [this.#appsScope] : []),
        this.#homeScope,
        ...this.#retiringScopes,
      ];
      for (const scope of orderedScopes) {
        addWildcard(`${label}.${scope.domain}`, scope);
      }
    }
    return targets;
  }

  #readTargets(hostname: string, appHostSuffix?: string): readonly DnsTarget[] {
    return this.#allTargetsForHome(hostname, appHostSuffix);
  }

  #removeTargets(hostname: string, appHostSuffix?: string): readonly DnsTarget[] {
    if (hostname.startsWith("*.")) {
      const suffix = hostname.slice(2);
      if (!CloudComputerAppHostSuffixSchema.safeParse(suffix).success) {
        throw refused("bad_request", "Invalid Cloud Computer DNS name");
      }
      const scope = this.#allScopes.find((candidate) => this.#owns(candidate, suffix));
      if (!scope) {
        throw refused("bad_request", "The Cloud Computer DNS name is outside its domain");
      }
      return [{ name: hostname, scope }];
    }
    return this.#allTargetsForHome(hostname, appHostSuffix);
  }

  async #list(target: DnsTarget, signal: AbortSignal) {
    return (await this.#lookup(target.scope, { "name.exact": target.name }, signal)).filter(
      (entry) => entry.name === target.name,
    );
  }

  async listManaged(signal: AbortSignal) {
    // Query each unique Cloudflare zone once, matching against every managed domain in that zone.
    const scopesByZone = new Map<string, ZoneScope[]>();
    for (const scope of this.#allScopes) {
      const list = scopesByZone.get(scope.zoneId) ?? [];
      list.push(scope);
      scopesByZone.set(scope.zoneId, list);
    }
    const seen = new Set<string>();
    const managedEntries: { id: z.infer<typeof CloudComputerIdSchema>; hostname: string }[] = [];
    for (const scopes of scopesByZone.values()) {
      const records = await this.#lookup(scopes[0]!, { "comment.startswith": owner }, signal);
      for (const record of records) {
        const isWildcard = record.name.startsWith("*.");
        const baseName = isWildcard ? record.name.slice(2) : record.name;
        const label = baseName.split(".")[0] ?? "";
        const id = CloudComputerIdSchema.safeParse(label.replace(/^cc-/u, "cc_"));
        if (
          !id.success ||
          !managed(record.comment) ||
          (record.type !== "A" && record.type !== "AAAA")
        ) {
          continue;
        }
        // Only canonical names under the Home domain, or wildcard names under any managed domain.
        const owned = isWildcard
          ? scopes.some((scope) => this.#owns(scope, baseName))
          : this.#owns(this.#homeScope, baseName) &&
            scopes.some((scope) => scope.zoneId === this.#homeScope.zoneId);
        if (!owned) continue;
        const key = `${id.data}:${record.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        managedEntries.push({ id: id.data, hostname: record.name });
      }
    }
    return managedEntries;
  }

  async #lookup(scope: ZoneScope, filter: Record<string, string>, signal: AbortSignal) {
    const result: RecordEntry[] = [];
    const url = new URL(scope.recordsUrl);
    const perPage = 100;
    for (let page = 1; ; page++) {
      url.search = new URLSearchParams({
        ...filter,
        page: String(page),
        per_page: String(perPage),
      }).toString();
      const response = await this.#request(url, listResponse, signal);
      result.push(...response.result);
      if (
        response.result_info?.total_pages !== undefined
          ? page >= response.result_info.total_pages
          : response.result.length < perPage
      )
        return result;
    }
  }

  #record(scope: ZoneScope, id: string): URL {
    return new URL(`${scope.recordsUrl.pathname}/${id}`, scope.recordsUrl);
  }

  async #delete(scope: ZoneScope, id: string, signal: AbortSignal) {
    try {
      await this.#request(this.#record(scope, id), deletedResponse, signal, "DELETE");
    } catch (error) {
      if (!(error instanceof RemoteRequestError) || error.status !== 404) throw error;
    }
  }

  #request<T>(url: URL, schema: z.ZodType<T>, signal: AbortSignal, method = "GET", body?: unknown) {
    return request("Cloudflare", url, this.#options, signal, json(schema), {
      method,
      body,
      headers: { authorization: `Bearer ${this.#options.token}` },
    });
  }
}

function sameAddress(type: "A" | "AAAA", left: string, right: string | null): boolean {
  if (left === right) return true;
  if (type !== "AAAA" || right === null || !z.ipv6().safeParse(left).success) return false;
  return new URL(`http://[${left}]`).hostname === new URL(`http://[${right}]`).hostname;
}
