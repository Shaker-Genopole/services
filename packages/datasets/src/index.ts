import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ECG_HEARTBEAT,
  GREEN_IOT_EDGE,
  HEALTHCARE_IOT,
  parseEcgHeartbeat,
  parseGreenIotEdge,
  parseHealthcareIot,
  type EdgeTaskRecord,
  type HeartbeatRecord,
  type VitalsRecord,
} from './kaggle.js';
export * from './csv.js';
export * from './kaggle.js';

/** Real rows cut from the Kaggle CSVs by scripts/make-fixtures.py, shipped with the package. */
export const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

/** `kaggle`: the full CSVs from `dir`; `fixture`: the bundled sample of the same CSVs. */
export type Source = 'kaggle' | 'fixture';

export interface Datasets {
  vitals: { source: Source; records: VitalsRecord[] };
  heartbeats: { source: Source; records: HeartbeatRecord[] };
  edgeTasks: { source: Source; records: EdgeTaskRecord[] };
}

/**
 * Loads the Kaggle CSVs from `dir` (see scripts/fetch-kaggle.sh). A file that is
 * missing there is read from the bundled fixtures, which are real rows of the
 * same datasets: no value is ever generated.
 */
export function loadDatasets(dir?: string, { heartbeatLimit = 20_000 } = {}): Datasets {
  const file = (...names: readonly string[]): { source: Source; csv: string } => {
    for (const [source, base] of [
      ['kaggle', dir],
      ['fixture', FIXTURES_DIR],
    ] as const) {
      for (const name of names) {
        if (base && existsSync(join(base, name)))
          return { source, csv: readFileSync(join(base, name), 'utf8') };
      }
    }
    throw new Error(`dataset file ${names.join(' or ')} not found in ${dir ?? '(no dir)'} or the fixtures`);
  };

  const vitals = file(HEALTHCARE_IOT.file);
  const beats = file(...ECG_HEARTBEAT.files);
  const edge = file(GREEN_IOT_EDGE.file);

  return {
    vitals: { source: vitals.source, records: parseHealthcareIot(vitals.csv) },
    heartbeats: { source: beats.source, records: parseEcgHeartbeat(beats.csv, heartbeatLimit) },
    edgeTasks: { source: edge.source, records: parseGreenIotEdge(edge.csv) },
  };
}

export interface EdgeNodeProfile {
  edgeNodeId: string;
  tasks: number;
  /** p95 network latency (ms), rounded up: the latency a provider can commit to. */
  latencyP95Ms: number;
  /** Mean free storage converted to GB for a nominal 2 TB node. */
  storageGb: number;
  /** Mean available CPU converted to millicores for a nominal 16-core node. */
  cpuMillicores: number;
  /** Indicative hourly price in micro-USD derived from power draw and QoS. */
  costMicroUsd: number;
  completionRate: number;
  meanQos: number;
}

const p95 = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(0.95 * (s.length - 1)))] ?? 0;
};

/**
 * Aggregates Green IoT edge task records into per-node capability profiles.
 * These become the hidden figures behind negotiation offers (Scenario 2).
 */
export function edgeNodeProfiles(records: EdgeTaskRecord[]): EdgeNodeProfile[] {
  const byNode = new Map<string, EdgeTaskRecord[]>();
  for (const r of records) byNode.set(r.edgeNodeId, [...(byNode.get(r.edgeNodeId) ?? []), r]);
  return [...byNode.entries()]
    .map(([edgeNodeId, rs]) => {
      const mean = (f: (r: EdgeTaskRecord) => number) => rs.reduce((a, r) => a + f(r), 0) / rs.length;
      const meanQos = mean((r) => r.qosScore);
      const power = mean((r) => r.powerConsumptionW);
      return {
        edgeNodeId,
        tasks: rs.length,
        latencyP95Ms: Math.ceil(p95(rs.map((r) => r.networkLatencyMs))),
        storageGb: Math.round(2048 * (1 - mean((r) => r.storageUtilizationPercent) / 100)),
        cpuMillicores: Math.round(16_000 * (mean((r) => r.availableCpuPercent) / 100)),
        costMicroUsd: Math.round(400_000 + power * 6_000 + meanQos * 500_000),
        completionRate: rs.filter((r) => r.completed).length / rs.length,
        meanQos,
      };
    })
    .sort((a, b) => a.edgeNodeId.localeCompare(b.edgeNodeId));
}
