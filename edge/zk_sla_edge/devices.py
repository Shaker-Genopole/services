"""Virtual ESP32 medical sensors replaying the Kaggle datasets.

Values come from `ziya07/healthcare-iot-data` (temperature, blood pressure,
heart rate, battery) and from the MIT-BIH beats of `shayanfazeli/heartbeat`
(ECG). Without the full CSVs the bundled fixtures are used: real rows of the
same files (packages/datasets/fixtures). No value is generated, so only the
kinds a dataset backs can be replayed. Faults reproduce what breaks an SLA: a
device that goes offline, drops samples, or delivers them late.
"""

from __future__ import annotations

import csv
import os
import random
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

KINDS = ("ecg", "temperature", "blood_pressure")  # kinds a public dataset backs
FIXTURES = Path(os.environ.get("EDGE_FIXTURES_DIR", Path(__file__).resolve().parents[2] / "packages" / "datasets" / "fixtures"))
FAULT_MODES = ("none", "offline", "drop", "delay")


@dataclass
class Fault:
    mode: str = "none"
    rate: float = 0.0  # drop probability for "drop"
    delay_ms: int = 0  # added uplink latency for "delay"


@dataclass
class VirtualDevice:
    identifiant: str
    thing_name: str
    ip_address: str
    kind: str
    interval_sec: float
    position: dict[str, float]
    ward: str = ""
    battery: float = 100.0
    wifi_connected: bool = True
    sleeping: bool = False
    fault: Fault = field(default_factory=Fault)
    cursor: int = 0

    def capability(self) -> dict[str, Any]:
        return {
            "identifiant": self.identifiant,
            "thing_name": self.thing_name,
            "ip_address": self.ip_address,
            "kind": self.kind,
            "interval_sec": self.interval_sec,
            "position": self.position,
            "ward": self.ward,
            "battery": round(self.battery, 1),
            "wifi_connected": self.wifi_connected,
            "sleeping": self.sleeping,
            "fault": vars(self.fault),
        }


class Replay:
    """Real Kaggle rows per sensor kind, cycled: the full CSVs, else the bundled fixtures."""

    def __init__(self, data_dir: str | Path | None, ecg_beats: int = 2000):
        dirs = [Path(data_dir)] if data_dir else []
        vitals, self.source = self._find(dirs, "healthcare_iot_target_dataset_5000.csv", "healthcare_iot_target_dataset.csv")
        beats, _ = self._find(dirs, "mitbih_test.csv")
        self.vitals: list[dict[str, float]] = []
        with vitals.open(encoding="utf-8") as f:
            for row in csv.DictReader(f):
                self.vitals.append(
                    {
                        "temperature": float(row["Temperature (°C)"]),
                        "systolic": float(row["Systolic_BP (mmHg)"]),
                        "diastolic": float(row["Diastolic_BP (mmHg)"]),
                        "heart_rate": float(row["Heart_Rate (bpm)"]),
                        "battery": float(row["Device_Battery_Level (%)"]),
                    }
                )
        with beats.open(encoding="utf-8") as f:
            rows = list(csv.reader(f))
        # the CSV is sorted by class: keep every k-th beat to keep its class balance
        step = max(1, len(rows) // ecg_beats)
        self.ecg = [[float(v) for v in r] for r in rows[::step][:ecg_beats]]
        self.files = {"vitals": vitals.name, "ecg": beats.name}

    @staticmethod
    def _find(dirs: list[Path], *names: str) -> tuple[Path, str]:
        for source, base in [*(("kaggle", d) for d in dirs), ("fixture", FIXTURES)]:
            for name in names:
                if (base / name).exists():
                    return base / name, source
        raise FileNotFoundError(f"none of {names} in {[str(d) for d in dirs]} or {FIXTURES}")

    def sample(self, kind: str, i: int) -> dict[str, Any]:
        if kind == "ecg":
            beat = self.ecg[i % len(self.ecg)]
            # peak amplitude of the beat; the class label is the last column
            return {"value": round(max(beat[:-1]), 4), "label": int(beat[-1]), "row": i % len(self.ecg)}
        v = self.vitals[i % len(self.vitals)]
        row = i % len(self.vitals)
        if kind == "temperature":
            return {"value": v["temperature"], "row": row}
        if kind == "blood_pressure":
            # a cuff reports the pulse with the pressure
            return {"value": v["systolic"], "diastolic": v["diastolic"], "heart_rate": v["heart_rate"], "row": row}
        raise ValueError(f"no public dataset backs sensor kind {kind!r}")


class Fleet:
    """Thread-safe registry of virtual devices (the mock ESP32 network)."""

    def __init__(self, devices: list[VirtualDevice], replay: Replay, seed: int = 7):
        self._devices = {d.identifiant: d for d in devices}
        self._replay = replay
        self._rnd = random.Random(seed)
        self._lock = threading.Lock()

    @classmethod
    def from_yaml(cls, path: str | Path, data_dir: str | Path | None = None) -> "Fleet":
        raw = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
        devices = []
        for d in raw["devices"]:
            if d["kind"] not in KINDS:
                raise ValueError(f"sensor kind {d['kind']!r} has no public dataset to replay; use one of {KINDS}")
            devices.append(VirtualDevice(**d))
        return cls(devices, Replay(data_dir))

    @property
    def source(self) -> str:
        return self._replay.source

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            return [d.capability() for d in self._devices.values()]

    def get(self, identifiant: str) -> VirtualDevice:
        try:
            return self._devices[identifiant]
        except KeyError:
            raise KeyError(f"device {identifiant!r} is not registered") from None

    def read(self, identifiant: str, now_ms: int) -> dict[str, Any] | None:
        """Next reading of a device, or None when the device cannot deliver one."""
        with self._lock:
            d = self.get(identifiant)
            if d.sleeping or not d.wifi_connected or d.fault.mode == "offline":
                return None
            d.cursor += 1
            d.battery = max(0.0, d.battery - 0.01)
            if d.fault.mode == "drop" and self._rnd.random() < d.fault.rate:
                return None
            s = self._replay.sample(d.kind, d.cursor + hash(d.identifiant) % 997)
            delay = d.fault.delay_ms if d.fault.mode == "delay" else 0
            return {
                "identifiant": d.identifiant,
                "kind": d.kind,
                "sampledAt": now_ms - delay,
                "battery": round(d.battery, 1),
                **s,
            }

    def set_sleep(self, identifiant: str, sleeping: bool) -> dict[str, Any]:
        with self._lock:
            d = self.get(identifiant)
            d.sleeping = sleeping
            return d.capability()

    def set_fault(self, identifiant: str, mode: str, rate: float = 0.0, delay_ms: int = 0) -> dict[str, Any]:
        if mode not in FAULT_MODES:
            raise ValueError(f"fault mode must be one of {FAULT_MODES}")
        if not 0.0 <= rate <= 1.0 or delay_ms < 0:
            raise ValueError("rate must be in [0, 1] and delay_ms >= 0")
        with self._lock:
            d = self.get(identifiant)
            d.fault = Fault(mode, rate, delay_ms)
            d.wifi_connected = mode != "offline"
            return d.capability()
