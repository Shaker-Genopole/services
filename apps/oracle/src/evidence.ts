import {
  InsufficientTelemetryError,
  buildSlaComplianceInput,
  deploymentSecrets,
  evaluateSla,
  metricsCommitment,
} from '@zk-sla/circuits';
import { summarisePeriod, type Sample } from '@zk-sla/evidence';
import type { Agreement, DeploymentDescription } from '@zk-sla/shared-entities';

export interface PeriodEvidence {
  period: number;
  /** Poseidon commitment the `sla_compliance` circuit outputs for this telemetry. */
  metricsCommitment: string;
  samples: number;
  compliant: boolean;
}

/**
 * Reduces an ended period to the commitment the gateway attests. It is the
 * exact circuit output for the same telemetry, so the provider can only settle
 * the period with a proof over what ingest recorded.
 */
export function periodEvidence(
  agreement: Agreement,
  deployment: DeploymentDescription,
  samples: Sample[],
  period: number,
): PeriodEvidence | null {
  if (agreement.startMs === undefined) return null;
  const from = agreement.startMs + period * agreement.terms.periodMs;
  const to = from + agreement.terms.periodMs;
  const telemetry = summarisePeriod(samples, deployment, from, to);
  try {
    const input = buildSlaComplianceInput({
      slaTag: agreement.tag,
      periodId: period,
      terms: agreement.terms,
      telemetry,
      deployment: deploymentSecrets({ ...deployment, salt: BigInt(deployment.salt) }),
    });
    return {
      period,
      metricsCommitment: metricsCommitment(input).toString(),
      samples: telemetry.latenciesMs.length,
      compliant: evaluateSla(input).compliant,
    };
  } catch (err) {
    if (err instanceof InsufficientTelemetryError) return null;
    throw err;
  }
}

/** Ended periods of an active agreement that still need an attestation, oldest first. */
export function periodsToAttest(agreement: Agreement, attested: ReadonlySet<number>, now: number): number[] {
  if (agreement.status !== 'active' || agreement.startMs === undefined) return [];
  const { periodMs, totalPeriods, graceMs } = agreement.terms;
  const ended = Math.min(totalPeriods, Math.max(0, Math.floor((now - agreement.startMs) / periodMs)));
  const out: number[] = [];
  for (let p = 0; p < ended; p++) {
    const end = agreement.startMs + (p + 1) * periodMs;
    if (!attested.has(p) && now <= end + graceMs) out.push(p);
  }
  return out;
}
