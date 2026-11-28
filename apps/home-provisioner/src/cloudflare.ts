import {
  CloudComputerAppHostSuffixSchema,
  CloudComputerIdSchema,
  CloudComputerHostnameSchema,
  type CloudComputerId,
} from "@opensteer/control-plane-protocol";
import { refused } from "@opensteer/core";
import { z } from "zod";
import {
  AppHostSuffixMismatchError,
  confirmProviderAcceptance,
  json,
  RemoteRequestError,
  request,
  type HttpOptions,
} from "./http.js";
import type { Addresses, DnsProvider, EnsureDnsResult, PublishDnsWrite } from "./provider.js";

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
    id?: CloudComputerId,
  ): Promise<EnsureDnsResult | void> {
    const { targets, appHostSuffixMismatch } = this.#writeTargets(hostname, appHostSuffix, id);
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
    return appHostSuffixMismatch ? { appHostSuffixMismatch } : undefined;
  }

  async observeWrites(
    hostname: string,
    signal: AbortSignal,
    _appHostSuffix?: string,
    id?: CloudComputerId,
  ) {
    const targets = this.#readTargets(hostname, id);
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
    _appHostSuffix?: string,
    id?: CloudComputerId,
  ): Promise<void> {
    const targets = this.#removeTargets(hostname, id);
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

  #wildcardTarget(
    hostname: string,
    appHostSuffix: string,
    id?: CloudComputerId,
  ): { readonly target: DnsTarget } | { readonly mismatch: AppHostSuffixMismatchError } {
    const configuredAppsDomain = this.#appsScope?.domain;
    const mismatch = (message: string) => ({
      mismatch: new AppHostSuffixMismatchError({
        computerId: id,
        appHostSuffix,
        configuredAppsDomain,
        message,
      }),
    });
    if (!CloudComputerAppHostSuffixSchema.safeParse(appHostSuffix).success) {
      return mismatch(
        `Skipping wildcard DNS for invalid appHostSuffix (${appHostSuffix}); canonical Home DNS still written.`,
      );
    }
    const homeLabel = id ? homeLabelFromId(id) : hostname.split(".")[0];
    if (!homeLabel || !this.#appsScope) {
      return mismatch(
        `Skipping wildcard DNS for ${appHostSuffix}: OPENSTEER_HOME_APPS_DOMAIN is not configured on the provisioner; canonical Home DNS still written.`,
      );
    }
    // S1: require exact <home-label>.<configured-apps-domain> (no extra labels, never Home domain).
    const expected = `${homeLabel}.${this.#appsScope.domain}`;
    if (appHostSuffix !== expected) {
      return mismatch(
        `Skipping wildcard DNS for ${appHostSuffix}: expected ${expected} for OPENSTEER_HOME_APPS_DOMAIN=${this.#appsScope.domain}; canonical Home DNS still written.`,
      );
    }
    return { target: { name: `*.${appHostSuffix}`, scope: this.#appsScope } };
  }

  #writeTargets(
    hostname: string,
    appHostSuffix?: string,
    id?: CloudComputerId,
  ): {
    readonly targets: readonly DnsTarget[];
    readonly appHostSuffixMismatch?: AppHostSuffixMismatchError;
  } {
    const canonical = this.#canonicalTarget(hostname);
    if (appHostSuffix === undefined) return { targets: [canonical] };
    const resolved = this.#wildcardTarget(hostname, appHostSuffix, id);
    if ("mismatch" in resolved) {
      return { targets: [canonical], appHostSuffixMismatch: resolved.mismatch };
    }
    return { targets: [canonical, resolved.target] };
  }

  /**
   * Canonical target plus EVERY managed wildcard name for this Home's `cc-<uuid>` label across
   * EVERY managed zone (apps zone, Home zone, retiring zones), regardless of what desired state
   * says (M3(a)). Derives the Home's label from its `CloudComputerId` whenever supplied so
   * withdrawal and release checks never depend on hostname construction alone.
   */
  #allTargetsForHome(hostname: string, id?: CloudComputerId): readonly DnsTarget[] {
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
    const label = id ? homeLabelFromId(id) : (hostname.split(".")[0] ?? "");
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

  #readTargets(hostname: string, id?: CloudComputerId): readonly DnsTarget[] {
    return this.#allTargetsForHome(hostname, id);
  }

  #removeTargets(hostname: string, id?: CloudComputerId): readonly DnsTarget[] {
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
    return this.#allTargetsForHome(hostname, id);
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

function homeLabelFromId(id: CloudComputerId): string {
  if (!CloudComputerIdSchema.safeParse(id).success) {
    throw refused("bad_request", "Invalid Cloud Computer ID");
  }
  return id.replace(/^cc_/u, "cc-");
}

function sameAddress(type: "A" | "AAAA", left: string, right: string | null): boolean {
  if (left === right) return true;
  if (type !== "AAAA" || right === null || !z.ipv6().safeParse(left).success) return false;
  return new URL(`http://[${left}]`).hostname === new URL(`http://[${right}]`).hostname;
}
