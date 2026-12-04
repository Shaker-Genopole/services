#!/usr/bin/env python3
"""Cuts small real samples of the Kaggle CSVs into fixtures/ for tests and CI.

Rows are copied, never generated: every k-th row is kept so the sample has the
dataset's own class balance, and ECG samples are written with 4 significant
digits to keep the files small. Usage: python make-fixtures.py [data_dir]
"""

import csv
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE.parents[2] / "data"
OUT = HERE.parent / "fixtures"

# fixture name: (source file, rows kept)
SAMPLES = {
    "healthcare_iot_target_dataset.csv": ("healthcare_iot_target_dataset_5000.csv", 500),
    "Green_IoT_Edge_Resource_Allocation_Dataset.csv": ("Green_IoT_Edge_Resource_Allocation_Dataset.csv", 600),
    "mitbih_test.csv": ("mitbih_test.csv", 400),
}


def every_kth(rows, n):
    k = max(1, len(rows) // n)
    return rows[::k][:n]


def compact(v):
    x = float(v)
    return "0" if x == 0 else f"{x:.4g}"


OUT.mkdir(exist_ok=True)
for name, (source, n) in SAMPLES.items():
    with (DATA / source).open(encoding="utf-8", newline="") as f:
        rows = list(csv.reader(f))
    headerless = name.startswith("mitbih")
    header, body = ([], rows) if headerless else (rows[:1], rows[1:])
    picked = every_kth(body, n)
    if headerless:
        picked = [[compact(v) for v in r[:-1]] + [str(int(float(r[-1])))] for r in picked]
    with (OUT / name).open("w", encoding="utf-8", newline="") as f:
        csv.writer(f, lineterminator="\n").writerows(header + picked)
    print(f"{name}: {len(picked)} of {len(body)} rows")
