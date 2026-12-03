// Request-scale benchmark of the microservices on a real RabbitMQ broker and a
// real MongoDB, with telemetry and SLA periods built from the Kaggle datasets.
//
//   node bench/scale.mjs <broker|ingest|provers|all> [--data data] [--amqp amqp://localhost]
//                        [--out ../zk-circuits/benchmark/results]
//
// broker   queue throughput and end-to-end latency vs consumer count; each
//          consumer runs ingest's real batch-to-document conversion
// ingest   HTTP load on 1/2/4 telemetry-ingest replicas writing to MongoDB,
//          swept over client concurrency
// provers  SLA periods queued on RabbitMQ and proven by N Groth16 worker
//          processes (the horizontal scaling of prover-worker)
import { fork } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus, totalmem, platform, release } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { ROOT, amqp, kaggleBatches, quantiles, requireFrom, round, writeCsv } from './lib.mjs';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string', default: join(ROOT, 'data') },
    amqp: { type: 'string', default: 'amqp://guest:guest@localhost:5672' },
    out: { type: 'string', default: join(ROOT, '..', 'zk-circuits', 'benchmark', 'results') },
    inputs: {
      type: 'string',
      default: join(ROOT, '..', 'zk-circuits', 'benchmark', 'inputs', 'sla_compliance'),
    },
  },
});
const which = positionals[0] ?? 'all';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { toDocuments } = await import('../apps/telemetry-ingest/dist/app.js');

function spawn(script, args) {
  const child = fork(join(ROOT, 'bench', script), args, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  return new Promise((resolve, reject) => {
    child.once('message', (m) => (m === 'ready' ? resolve(child) : reject(new Error(String(m)))));
    child.once('exit', (code) => reject(new Error(`${script} exited ${code}`)));
  });
}
const stop = (children) =>
  Promise.all(
    children.map(
      (c) => new Promise((r) => (c.exitCode !== null ? r() : (c.once('exit', r), c.kill('SIGTERM')))),
    ),
  );

// ---- E1: broker -------------------------------------------------------------------
const ask = (child, msg) =>
  new Promise((resolve) => {
    child.once('message', resolve);
    child.send(msg);
  });

async function broker() {
  const batches = kaggleBatches(values.data);
  const TOTAL = 40_000;
  const PUBLISHERS = 4;
  const rows = [];
  for (const consumers of [1, 2, 4, 8, 16]) {
    const q = 'bench.telemetry';
    const admin = await amqp.connect(values.amqp);
    const ach = await admin.createChannel();
    await ach.deleteQueue(q).catch(() => undefined);
    await ach.assertQueue(q, { durable: true });
    const pool = await Promise.all(
      Array.from({ length: consumers }, () => spawn('broker-consumer.mjs', [values.amqp, q])),
    );
    // Publishers on separate connections, persistent messages with publisher confirms.
    const t0 = Date.now();
    await Promise.all(
      Array.from({ length: PUBLISHERS }, async (_, p) => {
        const conn = await amqp.connect(values.amqp);
        const ch = await conn.createConfirmChannel();
        for (let i = p; i < TOTAL; i += PUBLISHERS) {
          const now = Date.now();
          const readings = batches[i % batches.length].map((r) => ({ ...r, sampledAt: now }));
          const ok = ch.sendToQueue(
            q,
            Buffer.from(JSON.stringify({ edgeNodeId: 'bench-edge', sentAt: now, readings })),
            {
              persistent: true,
            },
          );
          if (!ok) await new Promise((r) => ch.once('drain', r));
        }
        await ch.waitForConfirms();
        await conn.close();
      }),
    );
    const published = Date.now();
    let consumed = 0;
    while (consumed < TOTAL) {
      await sleep(100);
      consumed = (await Promise.all(pool.map((c) => ask(c, 'count')))).reduce((s, r) => s + r.count, 0);
    }
    const reports = await Promise.all(pool.map((c) => ask(c, 'stop')));
    const lastAt = Math.max(...reports.map((r) => r.lastAt));
    const lat = quantiles(reports.flatMap((r) => r.latencies));
    rows.push({
      consumers,
      publishers: PUBLISHERS,
      messages: TOTAL,
      readings_per_message: batches[0].length,
      publish_msgs_per_s: round(TOTAL / ((published - t0) / 1000), 0),
      consume_msgs_per_s: round(TOTAL / ((lastAt - t0) / 1000), 0),
      readings_per_s: round((TOTAL * batches[0].length) / ((lastAt - t0) / 1000), 0),
      latency_p50_ms: lat.p50,
      latency_p95_ms: lat.p95,
      latency_p99_ms: lat.p99,
    });
    console.log('[broker]', rows.at(-1));
    await ach.deleteQueue(q);
    await admin.close();
  }
  writeCsv(values.out, 'broker_throughput.csv', rows);
}

// ---- E2: ingest -------------------------------------------------------------------
async function ingest() {
  const { MongoMemoryServer } = await import(
    `file://${requireFrom('.').resolve('mongodb-memory-server').replace(/\\/g, '/')}`
  );
  const mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 120_000 } });
  const batches = kaggleBatches(values.data);
  const rows = [];
  const DURATION_MS = 8_000;
  for (const replicas of [1, 2, 4]) {
    const ports = Array.from({ length: replicas }, (_, i) => 18_100 + i);
    const servers = await Promise.all(
      ports.map((p) => spawn('ingest-server.mjs', [String(p), mongo.getUri()])),
    );
    for (const concurrency of [8, 32, 128, 512]) {
      const latencies = [];
      let ok = 0;
      let errors = 0;
      let rr = 0;
      const deadline = performance.now() + DURATION_MS;
      const client = async () => {
        while (performance.now() < deadline) {
          const port = ports[rr++ % ports.length];
          const now = Date.now();
          const readings = batches[rr % batches.length].map((r) => ({ ...r, sampledAt: now }));
          const t = performance.now();
          try {
            const res = await fetch(`http://127.0.0.1:${port}/ingest/batch`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: 'Bearer bench-edge-key-0001' },
              body: JSON.stringify({ edgeNodeId: 'bench-edge', sentAt: now, readings }),
            });
            await res.arrayBuffer();
            if (res.status === 202) {
              ok++;
              latencies.push(performance.now() - t);
            } else errors++;
          } catch {
            errors++;
          }
        }
      };
      const t0 = performance.now();
      await Promise.all(Array.from({ length: concurrency }, client));
      const secs = (performance.now() - t0) / 1000;
      const lat = quantiles(latencies);
      rows.push({
        replicas,
        concurrency,
        requests_per_s: round(ok / secs, 0),
        readings_per_s: round((ok * batches[0].length) / secs, 0),
        latency_p50_ms: lat.p50,
        latency_p95_ms: lat.p95,
        latency_p99_ms: lat.p99,
        error_rate_pct: round((100 * errors) / Math.max(1, ok + errors)),
      });
      console.log('[ingest]', rows.at(-1));
    }
    await stop(servers);
  }
  await mongo.stop();
  writeCsv(values.out, 'ingest_load.csv', rows);
}

// ---- E3: prover pool --------------------------------------------------------------
async function provers() {
  const { evaluateSla, buildSlaComplianceInput, deploymentSecrets } = await import(
    `file://${requireFrom('apps/prover-worker').resolve('@zk-sla/circuits').replace(/\\/g, '/')}`
  );
  const dep = deploymentSecrets({ deviceIds: ['x'], locations: ['y'], sensorConfig: {}, salt: 1n });
  const periods = readdirSync(values.inputs)
    .sort()
    .map((f) => JSON.parse(readFileSync(join(values.inputs, f), 'utf8')))
    .filter(
      (p) =>
        evaluateSla(
          buildSlaComplianceInput({
            slaTag: 1n,
            periodId: p.id,
            terms: p.terms,
            telemetry: p.telemetry,
            deployment: dep,
          }),
        ).compliant,
    );
  const JOBS = 64;
  const rows = [];
  const perJob = [];
  for (const workers of [1, 2, 4, 8, 16]) {
    const conn = await amqp.connect(values.amqp);
    const ch = await conn.createChannel();
    for (const q of ['bench.prove.sla', 'bench.prove.result']) {
      await ch.deleteQueue(q).catch(() => undefined);
      await ch.assertQueue(q, { durable: true });
    }
    const threads = Math.max(1, Math.floor(availableParallelism() / workers));
    const pool = await Promise.all(
      Array.from({ length: workers }, (_, i) =>
        spawn('prover-worker.mjs', [values.amqp, `w${i}`, String(threads)]),
      ),
    );
    const results = [];
    await ch.consume('bench.prove.result', (m) => {
      results.push(JSON.parse(m.content.toString()));
      ch.ack(m);
    });
    const t0 = Date.now();
    for (let i = 0; i < JOBS; i++) {
      const p = periods[i % periods.length];
      ch.sendToQueue(
        'bench.prove.sla',
        Buffer.from(JSON.stringify({ ...p, jobId: `${workers}-${i}`, enqueuedAt: Date.now() })),
        { persistent: true },
      );
    }
    while (results.length < JOBS) await sleep(50);
    const makespan = (Math.max(...results.map((r) => r.doneAt)) - t0) / 1000;
    const wait = quantiles(results.map((r) => r.startedAt - r.enqueuedAt));
    const service = quantiles(results.map((r) => r.doneAt - r.startedAt));
    const e2e = quantiles(results.map((r) => r.doneAt - r.enqueuedAt));
    rows.push({
      workers,
      threads_per_worker: threads,
      jobs: JOBS,
      valid: results.filter((r) => r.valid).length,
      makespan_s: round(makespan),
      throughput_periods_per_min: round((JOBS / makespan) * 60, 1),
      service_mean_ms: service.mean,
      service_p95_ms: service.p95,
      queue_wait_p50_ms: wait.p50,
      queue_wait_p95_ms: wait.p95,
      e2e_p50_ms: e2e.p50,
      e2e_p95_ms: e2e.p95,
    });
    for (const r of results) {
      perJob.push({
        workers,
        job: r.jobId,
        worker: r.workerId,
        queue_wait_ms: r.startedAt - r.enqueuedAt,
        service_ms: r.doneAt - r.startedAt,
        e2e_ms: r.doneAt - r.enqueuedAt,
      });
    }
    console.log('[provers]', rows.at(-1));
    await stop(pool);
    await conn.close();
  }
  writeCsv(values.out, 'scalability.csv', rows);
  writeCsv(values.out, 'scalability_jobs.csv', perJob);
}

const runs = { broker, ingest, provers };
for (const name of which === 'all' ? Object.keys(runs) : [which]) await runs[name]();
writeFileSync(
  join(values.out, `scale_environment_${which}.json`),
  JSON.stringify(
    {
      date: new Date().toISOString(),
      node: process.version,
      platform: `${platform()} ${release()}`,
      cpu: cpus()[0].model.trim(),
      cores: cpus().length,
      memoryGb: round(totalmem() / 2 ** 30, 1),
      rabbitmq: '4.4.1 (Erlang/OTP 28)',
      mongodb: 'mongodb-memory-server (mongod binary)',
    },
    null,
    2,
  ),
);
process.exit(0);
