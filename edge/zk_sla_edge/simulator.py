"""Mock ESP32 services in Flask, one route tree per virtual device.

    python -m zk_sla_edge.simulator --devices devices.yaml --data ../data --port 5000

Route names follow iot-deployment-simulation (`/api/core/...`,
`/api/device/...`), prefixed by the device so one process serves the fleet.
"""

from __future__ import annotations

import argparse
import time

from flask import Flask, jsonify, request

from .devices import Fleet


def create_app(fleet: Fleet, clock=lambda: int(time.time() * 1000)) -> Flask:
    app = Flask(__name__)

    def missing(identifiant: str):
        return jsonify(error=f"device {identifiant!r} is not registered"), 404

    @app.get("/healthz")
    def healthz():
        return jsonify(status="ok", source=fleet.source)

    @app.get("/api/devices")
    def devices():
        return jsonify(devices=fleet.list(), source=fleet.source)

    @app.get("/api/devices/<identifiant>/device/capability")
    def capability(identifiant: str):
        try:
            return jsonify(fleet.get(identifiant).capability())
        except KeyError:
            return missing(identifiant)

    @app.get("/api/devices/<identifiant>/core/reading")
    def reading(identifiant: str):
        try:
            r = fleet.read(identifiant, clock())
        except KeyError:
            return missing(identifiant)
        if r is None:
            # asleep, offline, or a dropped sample: the device answers nothing useful
            return jsonify(error="no reading available"), 503
        return jsonify(r)

    @app.get("/api/devices/<identifiant>/core/sleep")
    def get_sleep(identifiant: str):
        try:
            return jsonify(sleeping=fleet.get(identifiant).sleeping)
        except KeyError:
            return missing(identifiant)

    @app.post("/api/devices/<identifiant>/core/sleep")
    def set_sleep(identifiant: str):
        body = request.get_json(silent=True) or {}
        try:
            return jsonify(fleet.set_sleep(identifiant, bool(body.get("sleeping", True))))
        except KeyError:
            return missing(identifiant)

    @app.post("/api/devices/<identifiant>/fault")
    def set_fault(identifiant: str):
        body = request.get_json(silent=True) or {}
        try:
            return jsonify(
                fleet.set_fault(
                    identifiant,
                    str(body.get("mode", "none")),
                    float(body.get("rate", 0.0)),
                    int(body.get("delay_ms", 0)),
                )
            )
        except KeyError:
            return missing(identifiant)
        except ValueError as e:
            return jsonify(error=str(e)), 400

    return app


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--devices", default="devices.yaml")
    p.add_argument("--data", default=None, help="directory with the Kaggle CSVs")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=5000)
    a = p.parse_args()
    fleet = Fleet.from_yaml(a.devices, a.data)
    print(f"{len(fleet.list())} virtual devices, data source: {fleet.source}")
    create_app(fleet).run(host=a.host, port=a.port)


if __name__ == "__main__":
    main()
