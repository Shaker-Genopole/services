import { describe, expect, test } from 'vitest';
import { loadDatasets } from '@zk-sla/datasets';
import { EcgBeatClassifier, samplingIntervalSec, vitalAnomaly } from '../src/inference.js';

describe('ECG beat classifier', () => {
  test('flags most abnormal real MIT-BIH beats with a sub-kilobyte int8 model', () => {
    // Real beats: the bundled sample, or the full CSVs when DATASET_DIR is set. The
    // CSV is sorted by class, so every fifth beat is held out instead of the tail.
    const beats = loadDatasets(process.env.DATASET_DIR).heartbeats.records;
    const train = beats.filter((_, i) => i % 5 !== 0);
    const holdout = beats.filter((_, i) => i % 5 === 0);
    const model = EcgBeatClassifier.train(train);
    const abnormal = holdout.filter((b) => b.label !== 0);
    const flagged = abnormal.filter((b) => model.classify(b.signal) !== 0).length / abnormal.length;
    console.log(
      `[real ECG] ${beats.length} beats: 5-class accuracy ${model.accuracy(holdout).toFixed(3)}, ` +
        `abnormal beats flagged ${flagged.toFixed(3)}`,
    );
    expect(model.sizeBytes).toBeLessThan(1024);
    // a screening model: it must catch abnormal beats; the cloud tier confirms them
    expect(flagged).toBeGreaterThan(0.5);
  }, 60_000);
});

describe('vital-sign rules', () => {
  test('flag critical thresholds only', () => {
    expect(vitalAnomaly('temperature', 38.4)).toBe('fever');
    expect(vitalAnomaly('temperature', 36.9)).toBeUndefined();
    expect(vitalAnomaly('spo2', 88)).toBe('desaturation');
    expect(vitalAnomaly('cgm', 62)).toBe('hypoglycaemia');
    expect(vitalAnomaly('blood_pressure', 165)).toBe('hypertensive');
  });
});

describe('resource-aware sampling', () => {
  test('halves the sampling rate on low battery', () => {
    expect(samplingIntervalSec(2, 50, 20)).toBe(2);
    expect(samplingIntervalSec(2, 10, 20)).toBe(4);
  });
});
