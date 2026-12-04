import type { Datasets } from '@zk-sla/datasets';
import type { SensorKind, TelemetryReading } from '@zk-sla/shared-entities';
import { pseudonymize } from '@zk-sla/shared-utils';
import { EcgBeatClassifier, vitalAnomaly } from './inference.js';

/** Kinds a public dataset backs: the replay never invents a value for the others. */
export const REPLAYED_KINDS = [
  'ecg',
  'temperature',
  'blood_pressure',
] as const satisfies readonly SensorKind[];
export type ReplayedKind = (typeof REPLAYED_KINDS)[number];

export interface DeviceSpec {
  deviceId: string;
  kind: ReplayedKind;
  intervalSec: number;
}

/** Replays a Kaggle-derived stream for one device and runs local inference on it. */
export class SimulatedDevice {
  readonly deviceRef: string;
  battery: number;
  private cursor = 0;

  constructor(
    readonly spec: DeviceSpec,
    private readonly data: Datasets,
    private readonly classifier: EcgBeatClassifier,
    pseudonymKey: string,
    seed: number,
    /** Battery drain per sample in percentage points. */
    private readonly drain = 0.002,
  ) {
    this.deviceRef = pseudonymize(spec.deviceId, pseudonymKey);
    // the seed offsets the device into the dataset so devices do not replay in lockstep
    this.cursor = seed;
    const v = data.vitals.records;
    this.battery = v.length ? v[seed % v.length]!.deviceBatteryPercent : 100;
  }

  sample(agreementId: string, now: number): TelemetryReading {
    const i = this.cursor++;
    this.battery = Math.max(0, this.battery - this.drain);
    const { value, anomaly } = this.read(i);
    return {
      agreementId,
      deviceRef: this.deviceRef,
      kind: this.spec.kind,
      sampledAt: now,
      value,
      ...(anomaly ? { anomaly } : {}),
      battery: Math.round(this.battery * 10) / 10,
    };
  }

  private read(i: number): { value: number; anomaly?: string } {
    const vitals = this.data.vitals.records;
    const vital = vitals[i % vitals.length]!;
    switch (this.spec.kind) {
      case 'ecg': {
        const beats = this.data.heartbeats.records;
        const beat = beats[i % beats.length]!;
        const label = this.classifier.classify(beat.signal);
        return { value: label, anomaly: label === 0 ? undefined : `arrhythmia:${'NSVFQ'[label]}` };
      }
      case 'temperature': {
        const value = vital.temperatureC;
        return { value, anomaly: vitalAnomaly('temperature', value) };
      }
      case 'blood_pressure': {
        const value = vital.systolicMmHg;
        return { value, anomaly: vitalAnomaly('blood_pressure', value) };
      }
    }
  }
}
