// Evidence oracle: attests, for every ended SLA period, the commitment of the
// telemetry that ingest recorded, signed by the gateway key the consumer
// authorised on the agreement's `oracle::EvidenceBoard`. Without Sui
// configuration it records attestations off chain only, which prover workers
// still enforce.
import { z } from 'zod';
import { CollectionName, loadConfig, secretsShape, suiShape } from '@zk-sla/shared-configs';
import { connectMongo, ensureSchema } from '@zk-sla/shared-connections';
import type {
  Agreement,
  AttestationRecord,
  DeploymentDescription,
  DeploymentRecord,
  TelemetryDocument,
} from '@zk-sla/shared-entities';
import { createLogger, onShutdown, sleep, unseal } from '@zk-sla/shared-utils';
import { SuiSlaClient } from '@zk-sla/sui-client';
import { periodEvidence, periodsToAttest } from './evidence.js';

const cfg = loadConfig({
  ...suiShape,
  ...secretsShape,
  SERVICE_NAME: z.string().default('oracle'),
  ORACLE_TICK_MS: z.coerce.number().int().positive().default(5_000),
  /** Gateway key authorised on the evidence boards (bech32 `suiprivkey…`). */
  ORACLE_PRIVATE_KEY: z.string().optional(),
});
const logger = createLogger(cfg.SERVICE_NAME, cfg.LOG_LEVEL);
const { client, db } = await connectMongo(cfg.MONGODB_URI, cfg.DATABASE_NAME, logger);
await ensureSchema(db);

const sui = SuiSlaClient.fromEnv({ ...cfg, SUI_PRIVATE_KEY: cfg.ORACLE_PRIVATE_KEY });
const chain = sui?.canWrite ? sui : null;
const gateway = chain?.address ?? 'off-chain';
logger.info({ gateway }, chain ? 'attesting on chain' : 'attesting off chain only');

const agreements = db.collection<Agreement>(CollectionName.AGREEMENTS);
const attestations = db.collection<AttestationRecord>(CollectionName.ATTESTATIONS);
const deployments = db.collection<DeploymentRecord>(CollectionName.DEPLOYMENTS);
const telemetry = db.collection<TelemetryDocument>(CollectionName.TELEMETRY);

async function attestAgreement(a: Agreement, now: number) {
  const done = new Set(
    (await attestations.find({ agreementId: a._id }, { projection: { period: 1 } }).toArray()).map(
      (r) => r.period,
    ),
  );
  const due = periodsToAttest(a, done, now);
  if (!due.length) return;
  const sealed = await deployments.findOne({ _id: a._id });
  if (!sealed) return;
  const deployment = unseal<DeploymentDescription>(sealed.sealed, cfg.SEAL_KEY);

  for (const period of due) {
    const from = a.startMs! + period * a.terms.periodMs;
    const docs = await telemetry
      .find(
        { 'meta.agreementId': a._id, ts: { $gte: new Date(from), $lt: new Date(from + a.terms.periodMs) } },
        { projection: { ts: 1, latencyMs: 1, 'meta.deviceRef': 1 } },
      )
      .toArray();
    const samples = docs.map((d) => ({
      deviceRef: d.meta.deviceRef,
      ts: d.ts.getTime(),
      latencyMs: d.latencyMs,
    }));
    const evidence = periodEvidence(a, deployment, samples, period);
    if (!evidence) {
      logger.info({ agreementId: a._id, period }, 'too little telemetry to attest yet');
      continue;
    }
    const record: AttestationRecord = {
      _id: `${a._id}:${period}`,
      agreementId: a._id,
      period,
      metricsCommitment: evidence.metricsCommitment,
      samples: evidence.samples,
      compliant: evidence.compliant,
      gateway,
      attestedAt: new Date(),
    };
    if (chain && a.onChainId && a.evidenceBoardId) {
      const receipt = await chain.attestEvidence({
        boardId: a.evidenceBoardId,
        agreementId: a.onChainId,
        period,
        metricsCommitment: evidence.metricsCommitment,
        samples: evidence.samples,
      });
      if (!receipt.success) {
        logger.error({ agreementId: a._id, period, error: receipt.error }, 'on-chain attestation failed');
        continue;
      }
      Object.assign(record, { txDigest: receipt.digest, gasUsedMist: receipt.gasUsedMist });
    }
    // The _id makes attestation write-once, like the on-chain board.
    await attestations.insertOne(record).catch((err: { code?: number }) => {
      if (err.code !== 11000) throw err;
    });
    logger.info(
      { agreementId: a._id, period, compliant: evidence.compliant, tx: record.txDigest },
      'period attested',
    );
  }
}

let running = true;
onShutdown(logger, async () => {
  running = false;
  await client.close();
});
while (running) {
  const now = Date.now();
  for (const a of await agreements.find({ status: 'active' }).toArray()) {
    await attestAgreement(a, now).catch((err) =>
      logger.error({ err, agreementId: a._id }, 'attestation failed'),
    );
  }
  await sleep(cfg.ORACLE_TICK_MS);
}
