// Shared helpers for the scale benchmarks. Workspace packages are imported from
// their built dist so the benchmark runs the same code as the services.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const requireFrom = (pkgDir) => createRequire(join(ROOT, pkgDir, 'package.json'));
export const amqp = requireFrom('packages/shared-connections')('amqplib');

export const pseudonymize = (await import('../packages/shared-utils/dist/index.js')).pseudonymize;

export const round = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

export function quantiles(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => (s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : NaN);
  const mean = s.reduce((a, b) => a + b, 0) / (s.length || 1);
  return {
    mean: round(mean),
    p50: round(q(50)),
    p95: round(q(95)),
    p99: round(q(99)),
    max: round(s.at(-1) ?? NaN),
  };
}

export function writeCsv(dir, name, rows) {
  mkdirSync(dir, { recursive: true });
  const cols = Object.keys(rows[0]);
  writeFileSync(
    join(dir, name),
    [cols.join(','), ...rows.map((r) => cols.map((c) => r[c]).join(','))].join('\n') + '\n',
  );
}

/** Telemetry batches built from the Kaggle wearable vitals (ziya07/healthcare-iot-data). */
export function kaggleBatches(
  dataDir,
  { perBatch = 50, agreementId = 'bench-sla', key = 'bench-pseudonym-key-0001' } = {},
) {
  const [header, ...lines] = readFileSync(join(dataDir, 'healthcare_iot_target_dataset_5000.csv'), 'utf8')
    .trim()
    .split(/\r?\n/);
  const cols = header.split(',');
  const rows = lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v])));
  const kindOf = {
    Temperature: 'temperature',
    'Blood Pressure': 'blood_pressure',
    'Heart Rate': 'ecg',
    Battery: 'spo2',
  };
  const valueOf = {
    temperature: (r) => Number(r['Temperature (°C)']),
    blood_pressure: (r) => Number(r['Systolic_BP (mmHg)']),
    ecg: (r) => Number(r['Heart_Rate (bpm)']),
    spo2: (r) => Number(r['Device_Battery_Level (%)']),
  };
  const batches = [];
  for (let i = 0; i + perBatch <= rows.length; i += perBatch) {
    batches.push(
      rows.slice(i, i + perBatch).map((r) => {
        const kind = kindOf[r.Sensor_Type] ?? 'temperature';
        return {
          agreementId,
          deviceRef: pseudonymize(`sensor-${r.Sensor_ID}-patient-${r.Patient_ID}`, key),
          kind,
          sampledAt: 0, // stamped at send time
          value: valueOf[kind](r),
          battery: Number(r['Device_Battery_Level (%)']),
        };
      }),
    );
  }
  return batches;
}
