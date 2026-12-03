// One consumer process of the broker benchmark: converts every batch with the
// real ingest code, acks, and reports its count and latencies when told to stop.
// Usage: node broker-consumer.mjs <amqpUrl> <queue>
import { amqp } from './lib.mjs';

const [url, queue] = process.argv.slice(2);
const { toDocuments } = await import('../apps/telemetry-ingest/dist/app.js');
const conn = await amqp.connect(url);
const ch = await conn.createChannel();
await ch.prefetch(100);
const latencies = [];
let lastAt = 0;
await ch.consume(queue, (msg) => {
  const batch = JSON.parse(msg.content.toString());
  toDocuments(batch, Date.now(), 5_000);
  latencies.push(Date.now() - batch.sentAt);
  lastAt = Date.now();
  ch.ack(msg);
});
process.on('message', async (m) => {
  if (m === 'count') return process.send({ count: latencies.length });
  if (m !== 'stop') return;
  await conn.close().catch(() => undefined);
  process.send({ count: latencies.length, lastAt, latencies });
  process.exit(0);
});
process.send('ready');
