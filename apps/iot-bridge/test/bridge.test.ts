import { describe, expect, test } from 'vitest';
import { createLogger, pseudonymize } from '@zk-sla/shared-utils';
import { createBridgeApp, type ThingStore } from '../src/app.js';
import { AvailabilityTracker, parsePresence } from '../src/availability.js';
import { IotRegistry, type IotApi } from '../src/registry.js';
import { IngestForwarder, toReading } from '../src/telemetry.js';

const KEY = 'pseudonym-key-0123456789';

function fakeIot(responses: Record<string, unknown> = {}) {
  const calls: Array<{ name: string; input: any }> = [];
  const api: IotApi = {
    send: async (cmd: any) => {
      const name = cmd.constructor.name.replace(/Command$/, '');
      calls.push({ name, input: cmd.input });
      return responses[name] ?? {};
    },
  };
  return { api, calls };
}

const certArn = 'arn:aws:iot:eu-west-3:123456789012:cert/abc123';
const iotResponses = {
  CreateThing: { thingName: 'ecg-icu-03', thingArn: 'arn:aws:iot:eu-west-3:123456789012:thing/ecg-icu-03' },
  CreateKeysAndCertificate: {
    certificateId: 'abc123',
    certificateArn: certArn,
    certificatePem: '-----BEGIN CERTIFICATE-----',
    keyPair: { PrivateKey: '-----BEGIN RSA PRIVATE KEY-----', PublicKey: 'pub' },
  },
  ListThingPrincipals: { principals: [certArn] },
};

describe('IotRegistry', () => {
  test('provisions a thing with its own certificate and the least-privilege policy', async () => {
    const iot = fakeIot(iotResponses);
    const registry = new IotRegistry(iot.api, fakeIot().api, {
      thingPolicy: 'zk-sla-device',
      thingGroup: 'icu',
    });
    const thing = await registry.provision({ thingName: 'ecg-icu-03', agreementId: 'sla-1', kind: 'ecg' });
    expect(iot.calls.map((c) => c.name)).toEqual([
      'CreateThing',
      'AddThingToThingGroup',
      'CreateKeysAndCertificate',
      'AttachPolicy',
      'AttachThingPrincipal',
    ]);
    expect(iot.calls[0]!.input.attributePayload.attributes).toEqual({ agreementId: 'sla-1', kind: 'ecg' });
    expect(iot.calls[3]!.input).toEqual({ policyName: 'zk-sla-device', target: certArn });
    expect(thing).toMatchObject({ certificateId: 'abc123', privateKey: '-----BEGIN RSA PRIVATE KEY-----' });
  });

  test('rejects thing names AWS IoT would refuse', async () => {
    const registry = new IotRegistry(fakeIot().api, fakeIot().api, { thingPolicy: 'p' });
    await expect(
      registry.provision({ thingName: 'bed 3/ecg', agreementId: 'a', kind: 'ecg' }),
    ).rejects.toThrow();
  });

  test('decommissions in reverse: detach, deactivate, delete certificate, delete thing', async () => {
    const iot = fakeIot(iotResponses);
    const registry = new IotRegistry(iot.api, fakeIot().api, { thingPolicy: 'zk-sla-device' });
    expect(await registry.decommission('ecg-icu-03')).toEqual({ certificates: 1 });
    expect(iot.calls.map((c) => c.name)).toEqual([
      'ListThingPrincipals',
      'DetachThingPrincipal',
      'DetachPolicy',
      'UpdateCertificate',
      'DeleteCertificate',
      'DeleteThing',
    ]);
    expect(iot.calls[3]!.input).toEqual({ certificateId: 'abc123', newStatus: 'INACTIVE' });
  });

  test('writes the SLA terms to the named Device Shadow', async () => {
    const data = fakeIot();
    const registry = new IotRegistry(fakeIot().api, data.api, { thingPolicy: 'p' });
    await registry.configureSla('ecg-icu-03', {
      agreementId: 'sla-1',
      maxLatencyMs: 2000,
      maxIntervalSec: 300,
    });
    const { thingName, shadowName, payload } = data.calls[0]!.input;
    expect({ thingName, shadowName }).toEqual({ thingName: 'ecg-icu-03', shadowName: 'sla' });
    expect(JSON.parse(new TextDecoder().decode(payload)).state.desired.sla.maxLatencyMs).toBe(2000);
  });
});

describe('AvailabilityTracker', () => {
  test('integrates connected time from lifecycle events, in any arrival order', () => {
    const t = new AvailabilityTracker();
    t.record({ thingName: 'd', connected: false, timestamp: 7_000 });
    t.record({ thingName: 'd', connected: true, timestamp: 0 });
    t.record({ thingName: 'd', connected: true, timestamp: 8_000 });
    // up 0-7 s and 8-10 s of a 10 s window
    expect(t.availabilityBp('d', 0, 10_000)).toBe(9_000);
    // state carried in from before the window
    expect(t.availabilityBp('d', 1_000, 5_000)).toBe(10_000);
    expect(t.availabilityBp('unknown', 0, 10_000)).toBe(0);
  });

  test('parses AWS IoT presence events', () => {
    const e = parsePresence(
      '$aws/events/presence/disconnected/ecg-icu-03',
      Buffer.from(JSON.stringify({ clientId: 'ecg-icu-03', timestamp: 1234, eventType: 'disconnected' })),
    );
    expect(e).toEqual({ thingName: 'ecg-icu-03', connected: false, timestamp: 1234 });
    expect(parsePresence('sla/x/telemetry', Buffer.from('{}'))).toBeNull();
  });
});

describe('telemetry', () => {
  const binding = (name: string) =>
    name === 'ecg-icu-03' ? { agreementId: 'sla-1', kind: 'ecg' as const } : undefined;

  test('pseudonymises the thing name before readings leave the bridge', () => {
    const r = toReading(
      'sla/ecg-icu-03/telemetry',
      Buffer.from(JSON.stringify({ sampledAt: 1_700_000_000_000, value: 0.42, battery: 81 })),
      binding,
      KEY,
    );
    expect(r).toEqual({
      agreementId: 'sla-1',
      deviceRef: pseudonymize('ecg-icu-03', KEY),
      kind: 'ecg',
      sampledAt: 1_700_000_000_000,
      value: 0.42,
      battery: 81,
    });
    expect(JSON.stringify(r)).not.toContain('ecg-icu-03');
  });

  test('drops unknown devices and malformed payloads', () => {
    expect(
      toReading('sla/other/telemetry', Buffer.from('{"sampledAt":1,"value":1}'), binding, KEY),
    ).toBeNull();
    expect(toReading('sla/ecg-icu-03/telemetry', Buffer.from('not json'), binding, KEY)).toBeNull();
    expect(toReading('sla/ecg-icu-03/telemetry', Buffer.from('{"value":"x"}'), binding, KEY)).toBeNull();
  });

  test('keeps readings buffered while ingest is down', async () => {
    let up = false;
    const post = (async () =>
      up
        ? new Response(JSON.stringify({ accepted: 1 }), { status: 202 })
        : new Response('', { status: 503 })) as typeof fetch;
    const f = new IngestForwarder('http://ingest', 'aws-iot-bridge', 'k'.repeat(16), 10, post);
    f.push({ agreementId: 'a', deviceRef: 'f'.repeat(32), kind: 'ecg', sampledAt: 1, value: 1 });
    expect(await f.flush()).toBeNull();
    expect(f.pending).toBe(1);
    up = true;
    expect(await f.flush()).toEqual({ accepted: 1 });
    expect(f.pending).toBe(0);
  });
});

describe('bridge API', () => {
  const store = (): ThingStore & { rows: Map<string, any> } => {
    const rows = new Map<string, any>();
    return {
      rows,
      save: async (t) => void rows.set(t._id, t),
      remove: async (n) => void rows.delete(n),
      byAgreement: async (a) => [...rows.values()].filter((r) => r.agreementId === a),
    };
  };

  async function call(
    app: ReturnType<typeof createBridgeApp>,
    method: string,
    path: string,
    body?: unknown,
    auth = true,
  ) {
    const server = app.listen(0);
    const port = (server.address() as { port: number }).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(auth ? { authorization: `Bearer ${'a'.repeat(16)}` } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json() };
    } finally {
      server.close();
    }
  }

  test('provisions, reports availability and requires the API key', async () => {
    const things = store();
    const availability = new AvailabilityTracker();
    const app = createBridgeApp({
      apiKey: 'a'.repeat(16),
      registry: new IotRegistry(fakeIot(iotResponses).api, fakeIot().api, { thingPolicy: 'p' }),
      things,
      availability,
      logger: createLogger('test', 'silent'),
      now: () => 10_000,
    });
    expect(
      (
        await call(
          app,
          'POST',
          '/iot/things',
          { thingName: 'ecg-icu-03', agreementId: 'sla-1', kind: 'ecg' },
          false,
        )
      ).status,
    ).toBe(401);
    const created = await call(app, 'POST', '/iot/things', {
      thingName: 'ecg-icu-03',
      agreementId: 'sla-1',
      kind: 'ecg',
    });
    expect(created.status).toBe(201);
    expect(things.rows.get('ecg-icu-03')).toMatchObject({ agreementId: 'sla-1', certificateArn: certArn });

    availability.record({ thingName: 'ecg-icu-03', connected: true, timestamp: 0 });
    availability.record({ thingName: 'ecg-icu-03', connected: false, timestamp: 9_950 });
    const a = await call(app, 'GET', '/iot/availability?agreementId=sla-1&from=0');
    expect(a.body).toMatchObject({ meanAvailabilityBp: 9_950, devices: [{ thingName: 'ecg-icu-03' }] });

    expect(
      (
        await call(app, 'PUT', '/iot/things/ecg-icu-03/sla', {
          agreementId: 'sla-1',
          maxLatencyMs: 2000,
          maxIntervalSec: 300,
        })
      ).status,
    ).toBe(202);
    expect((await call(app, 'DELETE', '/iot/things/ecg-icu-03')).body).toEqual({ certificates: 1 });
    expect(things.rows.size).toBe(0);
  });
});
