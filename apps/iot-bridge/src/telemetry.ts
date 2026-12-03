// Device messages on `sla/<thingName>/telemetry` become ingest readings. The
// thing name is pseudonymised here, inside the hospital's AWS account, so the
// provider-facing ingest only ever sees HMAC pseudonyms.
import { z } from 'zod';
import type { SensorKind, TelemetryReading } from '@zk-sla/shared-entities';
import { pseudonymize } from '@zk-sla/shared-utils';

export const TELEMETRY_TOPIC = /^sla\/([a-zA-Z0-9:_-]{1,128})\/telemetry$/;

const deviceMessage = z.object({
  sampledAt: z.number().int().positive(),
  value: z.number().finite(),
  battery: z.number().min(0).max(100).optional(),
  anomaly: z.string().max(64).optional(),
});

export interface ThingBinding {
  agreementId: string;
  kind: SensorKind;
}

export function toReading(
  topic: string,
  payload: Buffer,
  binding: (thingName: string) => ThingBinding | undefined,
  pseudonymKey: string,
): TelemetryReading | null {
  const m = TELEMETRY_TOPIC.exec(topic);
  if (!m) return null;
  const thing = binding(m[1]!);
  if (!thing) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(payload.toString());
  } catch {
    return null;
  }
  const msg = deviceMessage.safeParse(raw);
  if (!msg.success) return null;
  return {
    agreementId: thing.agreementId,
    deviceRef: pseudonymize(m[1]!, pseudonymKey),
    kind: thing.kind,
    ...msg.data,
  };
}

/** Batches readings and posts them to telemetry-ingest as one edge node. */
export class IngestForwarder {
  private buffer: TelemetryReading[] = [];

  constructor(
    private readonly url: string,
    private readonly edgeNodeId: string,
    private readonly apiKey: string,
    private readonly maxBuffer = 50_000,
    private readonly post: typeof fetch = fetch,
  ) {}

  push(r: TelemetryReading) {
    if (this.buffer.length >= this.maxBuffer) this.buffer.shift();
    this.buffer.push(r);
  }

  get pending() {
    return this.buffer.length;
  }

  /** Sends up to 5 000 readings; keeps them for the next flush if ingest is unreachable. */
  async flush(): Promise<{ accepted: number } | null> {
    if (!this.buffer.length) return { accepted: 0 };
    const readings = this.buffer.slice(0, 5_000);
    try {
      const res = await this.post(`${this.url}/ingest/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ edgeNodeId: this.edgeNodeId, sentAt: Date.now(), readings }),
      });
      if (res.status >= 500) return null;
      this.buffer = this.buffer.slice(readings.length);
      return res.ok ? ((await res.json()) as { accepted: number }) : { accepted: 0 };
    } catch {
      return null;
    }
  }
}
