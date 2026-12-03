// One telemetry-ingest replica for the load test: the real Express app and a
// real MongoDB time-series collection. Usage: node ingest-server.mjs <port> <mongoUri>
const [port, mongoUri] = process.argv.slice(2);
const { createIngestApp } = await import('../apps/telemetry-ingest/dist/app.js');
const { connectMongo, ensureSchema } = await import('../packages/shared-connections/dist/index.js');
const { createLogger } = await import('../packages/shared-utils/dist/index.js');

const logger = createLogger(`ingest-${port}`, 'warn');
const { db } = await connectMongo(mongoUri, 'zk_sla_bench', logger);
await ensureSchema(db);
const telemetry = db.collection('telemetry');
const app = createIngestApp({
  edgeKeys: new Map([['bench-edge', 'bench-edge-key-0001']]),
  logger,
  insert: async (docs) => void (await telemetry.insertMany(docs, { ordered: false })),
  alert: () => undefined,
});
app.listen(Number(port), '127.0.0.1', () => process.send?.('ready'));
