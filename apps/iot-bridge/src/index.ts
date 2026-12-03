// AWS IoT bridge: provisions SLA devices in AWS IoT Core, writes their SLA
// terms to the Device Shadow, consumes their telemetry and lifecycle events
// over MQTT (mutual TLS, like IoT-Platform-BE's IotMessageProcessor), and
// forwards pseudonymised batches to telemetry-ingest as one edge node.
import { readFileSync } from 'node:fs';
import mqtt from 'mqtt';
import { z } from 'zod';
import { CollectionName, httpShape, loadConfig } from '@zk-sla/shared-configs';
import { connectMongo } from '@zk-sla/shared-connections';
import { createLogger, onShutdown } from '@zk-sla/shared-utils';
import { createBridgeApp, type ThingStore } from './app.js';
import { AvailabilityTracker, parsePresence } from './availability.js';
import { IotRegistry } from './registry.js';
import { IngestForwarder, toReading, type ThingBinding } from './telemetry.js';

const file = (path?: string) => (path ? readFileSync(path, 'utf8') : undefined);

const cfg = loadConfig({
  ...httpShape,
  SERVICE_NAME: z.string().default('iot-bridge'),
  PORT: z.coerce.number().int().positive().default(8082),
  AWS_REGION: z.string().default('eu-west-3'),
  /** `xxxx-ats.iot.<region>.amazonaws.com`; resolved with DescribeEndpoint when unset. */
  AWS_IOT_ENDPOINT: z.string().optional(),
  AWS_IOT_THING_POLICY: z.string().default('zk-sla-device'),
  AWS_IOT_THING_TYPE: z.string().optional(),
  AWS_IOT_THING_GROUP: z.string().optional(),
  /** Bridge client certificate (its own thing) for the MQTT subscription. */
  AWS_IOT_CLIENT_ID: z.string().default('zk-sla-iot-bridge'),
  AWS_IOT_CERT_FILE: z.string().optional(),
  AWS_IOT_KEY_FILE: z.string().optional(),
  AWS_IOT_ROOT_CA_FILE: z.string().optional(),
  BRIDGE_API_KEY: z.string().min(16),
  INGEST_URL: z.string().url().default('http://localhost:8081'),
  EDGE_NODE_ID: z.string().default('aws-iot-bridge'),
  EDGE_API_KEY: z.string().min(8),
  PSEUDONYM_KEY: z.string().min(16),
  BATCH_INTERVAL_MS: z.coerce.number().int().positive().default(1_000),
});
const logger = createLogger(cfg.SERVICE_NAME, cfg.LOG_LEVEL);

const { client, db } = await connectMongo(cfg.MONGODB_URI, cfg.DATABASE_NAME, logger);
const thingsCol = db.collection<{
  _id: string;
  agreementId: string;
  kind: ThingBinding['kind'];
  certificateArn: string;
}>(CollectionName.THINGS);
const presence = db.collection<{ thingName: string; connected: boolean; timestamp: number }>(
  CollectionName.PRESENCE,
);
await presence.createIndex({ thingName: 1, timestamp: 1 });

const endpoint = cfg.AWS_IOT_ENDPOINT ?? (await IotRegistry.dataEndpoint(cfg.AWS_REGION));
const registry = IotRegistry.create(
  cfg.AWS_REGION,
  {
    thingPolicy: cfg.AWS_IOT_THING_POLICY,
    thingType: cfg.AWS_IOT_THING_TYPE,
    thingGroup: cfg.AWS_IOT_THING_GROUP,
    rootCaPem: file(cfg.AWS_IOT_ROOT_CA_FILE),
  },
  endpoint,
);

// Bindings are cached in memory and refreshed on provisioning.
const bindings = new Map<string, ThingBinding>();
for (const t of await thingsCol.find().toArray())
  bindings.set(t._id, { agreementId: t.agreementId, kind: t.kind });
const things: ThingStore = {
  save: async (t) => {
    await thingsCol.updateOne({ _id: t._id }, { $set: t }, { upsert: true });
    bindings.set(t._id, { agreementId: t.agreementId, kind: t.kind });
  },
  remove: async (name) => {
    await thingsCol.deleteOne({ _id: name });
    bindings.delete(name);
  },
  byAgreement: (agreementId) => thingsCol.find({ agreementId }, { projection: { _id: 1 } }).toArray(),
};

const availability = new AvailabilityTracker();
const since = Date.now() - 7 * 86_400_000;
for (const e of await presence
  .find({ timestamp: { $gte: since } })
  .sort({ timestamp: 1 })
  .toArray()) {
  availability.record(e);
}

const forwarder = new IngestForwarder(cfg.INGEST_URL, cfg.EDGE_NODE_ID, cfg.EDGE_API_KEY);

let mqttClient: mqtt.MqttClient | null = null;
if (cfg.AWS_IOT_CERT_FILE && cfg.AWS_IOT_KEY_FILE) {
  mqttClient = mqtt.connect({
    host: endpoint,
    port: 8883,
    protocol: 'mqtts',
    clientId: cfg.AWS_IOT_CLIENT_ID,
    cert: file(cfg.AWS_IOT_CERT_FILE),
    key: file(cfg.AWS_IOT_KEY_FILE),
    ca: file(cfg.AWS_IOT_ROOT_CA_FILE),
    protocolVersion: 5,
    clean: true,
    reconnectPeriod: 5_000,
  });
  mqttClient.on('connect', () => {
    logger.info({ endpoint }, 'connected to aws iot core');
    mqttClient!.subscribe(
      ['$aws/events/presence/connected/+', '$aws/events/presence/disconnected/+', 'sla/+/telemetry'],
      {
        qos: 1,
      },
    );
  });
  mqttClient.on('error', (err) => logger.error({ err }, 'mqtt error'));
  mqttClient.on('message', (topic, payload) => {
    if (topic.startsWith('$aws/events/presence/')) {
      const e = parsePresence(topic, payload);
      if (!e) return;
      availability.record(e);
      void presence.insertOne({ ...e }).catch((err) => logger.warn({ err }, 'presence not persisted'));
      return;
    }
    const reading = toReading(topic, payload, (name) => bindings.get(name), cfg.PSEUDONYM_KEY);
    if (reading) forwarder.push(reading);
  });
} else {
  logger.warn(
    'AWS_IOT_CERT_FILE / AWS_IOT_KEY_FILE not set: device management API only, no telemetry consumer',
  );
}

const flusher = setInterval(async () => {
  const out = await forwarder.flush();
  if (out === null) logger.warn({ pending: forwarder.pending }, 'ingest unreachable, buffering');
  availability.prune(Date.now() - 7 * 86_400_000);
}, cfg.BATCH_INTERVAL_MS);

const app = createBridgeApp({ apiKey: cfg.BRIDGE_API_KEY, registry, things, availability, logger });
const server = app.listen(cfg.PORT, cfg.BIND, () => logger.info({ port: cfg.PORT }, 'iot-bridge listening'));

onShutdown(logger, async () => {
  clearInterval(flusher);
  await forwarder.flush();
  mqttClient?.end();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await client.close();
});
