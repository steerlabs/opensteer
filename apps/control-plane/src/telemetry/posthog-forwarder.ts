import type {
  TelemetryBatchRequest,
  TelemetryEvent,
} from "@opensteer/control-plane-protocol/telemetry";

const defaultTimeoutMs = 5_000;

export interface PostHogForwarderOptions {
  readonly apiKey: string;
  readonly host: URL;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface TelemetryForwarder {
  forward(batch: TelemetryBatchRequest, events: readonly TelemetryEvent[]): Promise<void>;
}

/**
 * Optional, IP-stripped PostHog sink. Receives only schema-validated coarse
 * events and explicitly disables GeoIP/IP capture.
 */
export class PostHogTelemetryForwarder implements TelemetryForwarder {
  readonly #apiKey: string;
  readonly #endpoint: URL;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: PostHogForwarderOptions) {
    this.#apiKey = options.apiKey;
    this.#endpoint = new URL("/batch/", options.host);
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  }

  async forward(batch: TelemetryBatchRequest, events: readonly TelemetryEvent[]): Promise<void> {
    if (events.length === 0) return;
    const payload = {
      api_key: this.#apiKey,
      batch: events.map((event) => ({
        uuid: event.eventId,
        event: event.name,
        distinct_id: batch.installId,
        timestamp: event.occurredAt,
        properties: {
          $insert_id: event.eventId,
          $geoip_disable: true,
          $ip: null,
          app_version: batch.appVersion,
          release_channel: batch.releaseChannel,
          platform: batch.platform,
          arch: batch.arch,
          os_version: batch.osVersion,
          ...event.properties,
        },
      })),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    timer.unref?.();
    try {
      const response = await this.#fetch(this.#endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`PostHog telemetry forward failed with HTTP ${response.status}`);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
