// Availability from AWS IoT lifecycle events (`$aws/events/presence/...`):
// the fraction of a window during which a device held an MQTT connection.

export interface PresenceEvent {
  thingName: string;
  connected: boolean;
  timestamp: number;
}

export class AvailabilityTracker {
  private readonly events = new Map<string, PresenceEvent[]>();

  record(e: PresenceEvent) {
    const list = this.events.get(e.thingName) ?? [];
    // Lifecycle events can arrive out of order; keep each list sorted.
    let i = list.length;
    while (i > 0 && list[i - 1]!.timestamp > e.timestamp) i--;
    list.splice(i, 0, e);
    this.events.set(e.thingName, list);
  }

  /** Connected milliseconds in [from, to) over the window length, in basis points. */
  availabilityBp(thingName: string, from: number, to: number): number {
    const list = this.events.get(thingName) ?? [];
    let connected = false;
    for (const e of list) {
      if (e.timestamp > from) break;
      connected = e.connected;
    }
    let since = connected ? from : null;
    let up = 0;
    for (const e of list) {
      if (e.timestamp <= from) continue;
      if (e.timestamp >= to) break;
      if (e.connected && since === null) since = e.timestamp;
      if (!e.connected && since !== null) {
        up += e.timestamp - since;
        since = null;
      }
    }
    if (since !== null) up += to - since;
    return Math.floor((up * 10_000) / (to - from));
  }

  /** Drops events older than `before`, keeping the last state before it. */
  prune(before: number) {
    for (const [thing, list] of this.events) {
      const idx = list.findLastIndex((e) => e.timestamp < before);
      if (idx > 0) this.events.set(thing, list.slice(idx));
    }
  }

  things() {
    return [...this.events.keys()];
  }
}

/** Parses an AWS IoT presence event; the topic carries the event type and client ID. */
export function parsePresence(topic: string, payload: Buffer): PresenceEvent | null {
  const m = /^\$aws\/events\/presence\/(connected|disconnected)\/(.+)$/.exec(topic);
  if (!m) return null;
  const body = JSON.parse(payload.toString()) as { clientId?: string; timestamp?: number };
  return {
    thingName: body.clientId ?? m[2]!,
    connected: m[1] === 'connected',
    timestamp: body.timestamp ?? Date.now(),
  };
}
