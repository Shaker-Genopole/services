import { afterAll, describe, expect, test } from 'vitest';
import {
  CIRCUITS,
  Prover,
  buildSlaComplianceInput,
  deploymentCommitment,
  deploymentSecrets,
} from '@zk-sla/circuits';
import { summarisePeriod, type Sample } from '@zk-sla/evidence';
import type { Agreement, DeploymentDescription } from '@zk-sla/shared-entities';
import { pseudonymize } from '@zk-sla/shared-utils';
import { periodEvidence, periodsToAttest } from '../src/evidence.js';

const START = 1_700_000_000_000;
const PERIOD_MS = 10 * 60_000;
const ecg = pseudonymize('ecg-ward-a-01', 'pepper');
const deployment: DeploymentDescription = {
  deviceIds: ['ecg-ward-a-01'],
  locations: ['ward-a'],
  sensorConfig: { ecgHz: 125 },
  devices: [{ deviceRef: ecg, kind: 'ecg', expectedIntervalSec: 5 }],
  salt: '424242',
};
const agreement: Agreement = {
  _id: 'sla-1',
  title: 'ward A',
  consumerId: 'h',
  providerId: 'p',
  status: 'active',
  startMs: START,
  tag: '777',
  deploymentCommitment: deploymentCommitment(
    deploymentSecrets({ ...deployment, salt: BigInt(deployment.salt) }),
  ).toString(),
  terms: {
    maxLatencyMs: 2000,
    latencyQuorumBp: 9500,
    minAvailabilityBp: 9900,
    maxIntervalSec: 300,
    periodMs: PERIOD_MS,
    totalPeriods: 3,
    graceMs: 60_000,
  } as Agreement['terms'],
  createdAt: new Date(),
  updatedAt: new Date(),
};
const samples: Sample[] = Array.from({ length: PERIOD_MS / 5000 }, (_, i) => ({
  deviceRef: ecg,
  ts: START + i * 5000,
  latencyMs: 300 + (i % 9) * 80,
}));

afterAll(() => Prover.shutdown());

describe('periodEvidence', () => {
  test('attests exactly the commitment the prover outputs for the same telemetry', async () => {
    const evidence = periodEvidence(agreement, deployment, samples, 0)!;
    expect(evidence.compliant).toBe(true);
    expect(evidence.samples).toBe(samples.length);

    const input = buildSlaComplianceInput({
      slaTag: agreement.tag,
      periodId: 0,
      terms: agreement.terms,
      telemetry: summarisePeriod(samples, deployment, START, START + PERIOD_MS),
      deployment: deploymentSecrets({ ...deployment, salt: BigInt(deployment.salt) }),
    });
    const proof = await new Prover().prove(CIRCUITS.SLA_COMPLIANCE, input);
    expect(proof.publicSignals[0]).toBe(evidence.metricsCommitment);
  });

  test('dropping samples after the fact changes the commitment', () => {
    const honest = periodEvidence(agreement, deployment, samples, 0)!;
    const trimmed = periodEvidence(agreement, deployment, samples.slice(0, -10), 0)!;
    expect(trimmed.metricsCommitment).not.toBe(honest.metricsCommitment);
  });

  test('a period without telemetry is not attested', () => {
    expect(periodEvidence(agreement, deployment, [], 1)).toBeNull();
  });
});

describe('periodsToAttest', () => {
  test('lists ended, unattested periods inside their grace window', () => {
    const now = START + 2 * PERIOD_MS + 30_000;
    expect(periodsToAttest(agreement, new Set(), now)).toEqual([1]);
    expect(periodsToAttest(agreement, new Set([1]), now)).toEqual([]);
    expect(periodsToAttest(agreement, new Set(), START + PERIOD_MS + 10)).toEqual([0]);
    expect(periodsToAttest({ ...agreement, status: 'proposed' }, new Set(), now)).toEqual([]);
  });
});
