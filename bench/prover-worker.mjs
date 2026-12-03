// One prover worker of the pool benchmark: consumes `bench.prove.sla` from
// RabbitMQ with prefetch 1 (as prover-worker does), proves the period with the
// real Groth16 prover, acks, and publishes its timing to `bench.prove.result`.
// Usage: node prover-worker.mjs <amqpUrl> <workerId> [threads]
//
// snarkjs sizes its thread pool from navigator.hardwareConcurrency (every host
// core). The pool shares one machine, so each worker gets its share of the cores,
// as a pod CPU limit would give it; without this, 8+ workers oversubscribe the
// CPU and a proof can stall.
import { amqp, requireFrom } from './lib.mjs';

const [url, workerId, threads] = process.argv.slice(2);
if (threads) Object.defineProperty(globalThis.navigator, 'hardwareConcurrency', { value: Number(threads) });
const circuitsDir = requireFrom('apps/prover-worker').resolve('@zk-sla/circuits');
const { CIRCUITS, Prover, buildSlaComplianceInput, deploymentSecrets, objectIdToTag } = await import(
  `file://${circuitsDir.replace(/\\/g, '/')}`
);

const DEPLOYMENT = deploymentSecrets({
  deviceIds: ['ecg-ward-a-01', 'ecg-ward-a-02', 'cgm-ward-b-07', 'temp-icu-03'],
  locations: ['building-2/floor-3/ward-a', 'building-2/floor-1/icu'],
  sensorConfig: { ecgHz: 125, cgmIntervalSec: 240, gateway: 'edge-gw-02' },
  salt: 0x1f2e3d4c5b6a79880123456789abcdefn,
});

const prover = new Prover();
const conn = await amqp.connect(url);
const ch = await conn.createChannel();
await ch.prefetch(1);
await ch.consume('bench.prove.sla', async (msg) => {
  const job = JSON.parse(msg.content.toString());
  const startedAt = Date.now();
  const input = buildSlaComplianceInput({
    slaTag: objectIdToTag(`0x${job.edgeNode.toString(16).padStart(64, '0')}`),
    periodId: job.id,
    terms: job.terms,
    telemetry: job.telemetry,
    deployment: DEPLOYMENT,
  });
  const proof = await prover.prove(CIRCUITS.SLA_COMPLIANCE, input);
  const { valid } = await prover.verify(CIRCUITS.SLA_COMPLIANCE, proof.proof, proof.publicSignals);
  const doneAt = Date.now();
  ch.sendToQueue(
    'bench.prove.result',
    Buffer.from(
      JSON.stringify({
        jobId: job.jobId,
        workerId,
        valid,
        enqueuedAt: job.enqueuedAt,
        startedAt,
        doneAt,
        provingMs: proof.provingMs,
      }),
    ),
  );
  ch.ack(msg);
});
process.send?.('ready');
process.on('SIGTERM', async () => {
  await conn.close().catch(() => undefined);
  await Prover.shutdown();
  process.exit(0);
});
