"""Edge gateway: polls the virtual sensors and uplinks their readings.

Two uplinks:
  * ``ingest``: pseudonymises device identifiers and posts batches to
    telemetry-ingest, as the TypeScript edge-agent does;
  * ``aws``: publishes each reading on ``sla/<thing>/telemetry`` to AWS IoT
    Core over mutual TLS; the iot-bridge pseudonymises before forwarding.

    python -m zk_sla_edge.gateway --simulator http://127.0.0.1:5000 \
        --uplink ingest --ingest http://localhost:8081 --agreement <id> \
        --edge-node edge-icu --edge-key dev-edge-icu-key --pseudonym-key ...
"""

from __future__ import annotations

import argparse
import json
import time
from dataclasses import dataclass, field
from typing import Any, Callable

import httpx

from . import pseudonymize


@dataclass
class Gateway:
    simulator: httpx.Client
    agreement_id: str
    pseudonym_key: str
    edge_node_id: str
    clock: Callable[[], float] = time.time
    devices: list[dict[str, Any]] = field(default_factory=list)
    next_due: dict[str, float] = field(default_factory=dict)
    buffer: list[dict[str, Any]] = field(default_factory=list)
    max_buffer: int = 50_000

    def refresh(self) -> None:
        self.devices = self.simulator.get("/api/devices").json()["devices"]

    def poll(self) -> int:
        """Reads every device whose interval elapsed; returns readings collected."""
        now = self.clock()
        got = 0
        for d in self.devices:
            ident = d["identifiant"]
            if self.next_due.get(ident, 0) > now:
                continue
            self.next_due[ident] = now + float(d["interval_sec"])
            r = self.simulator.get(f"/api/devices/{ident}/core/reading")
            if r.status_code != 200:
                continue
            got += 1
            if len(self.buffer) >= self.max_buffer:
                self.buffer.pop(0)  # store-and-forward bound
            self.buffer.append({**r.json(), "thing_name": d["thing_name"]})
        return got

    def ingest_batch(self) -> dict[str, Any] | None:
        if not self.buffer:
            return None
        readings = [
            {
                "agreementId": self.agreement_id,
                "deviceRef": pseudonymize(r["identifiant"], self.pseudonym_key),
                "kind": r["kind"],
                "sampledAt": int(r["sampledAt"]),
                "value": float(r["value"]),
                "battery": float(r["battery"]),
            }
            for r in self.buffer[:5000]
        ]
        return {"edgeNodeId": self.edge_node_id, "sentAt": int(self.clock() * 1000), "readings": readings}

    def flush_ingest(self, ingest: httpx.Client, edge_key: str) -> int | None:
        batch = self.ingest_batch()
        if batch is None:
            return 0
        try:
            res = ingest.post("/ingest/batch", json=batch, headers={"authorization": f"Bearer {edge_key}"})
        except httpx.HTTPError:
            return None  # keep buffering
        if res.status_code >= 500:
            return None
        del self.buffer[: len(batch["readings"])]
        return res.json().get("accepted", 0) if res.status_code == 202 else 0

    def flush_mqtt(self, publish: Callable[[str, str], None]) -> int:
        sent = 0
        while self.buffer:
            r = self.buffer.pop(0)
            payload = {"sampledAt": int(r["sampledAt"]), "value": float(r["value"]), "battery": float(r["battery"])}
            publish(f"sla/{r['thing_name']}/telemetry", json.dumps(payload))
            sent += 1
        return sent


def aws_publisher(endpoint: str, client_id: str, cert: str, key: str, ca: str) -> Callable[[str, str], None]:
    import paho.mqtt.client as mqtt

    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=client_id, protocol=mqtt.MQTTv5)
    client.tls_set(ca_certs=ca, certfile=cert, keyfile=key)
    client.connect(endpoint, 8883)
    client.loop_start()
    return lambda topic, payload: client.publish(topic, payload, qos=1)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--simulator", default="http://127.0.0.1:5000")
    p.add_argument("--uplink", choices=("ingest", "aws"), default="ingest")
    p.add_argument("--agreement", required=True)
    p.add_argument("--edge-node", default="edge-icu")
    p.add_argument("--pseudonym-key", required=True)
    p.add_argument("--ingest", default="http://localhost:8081")
    p.add_argument("--edge-key", default="")
    p.add_argument("--aws-endpoint", default="")
    p.add_argument("--aws-cert", default="")
    p.add_argument("--aws-key", default="")
    p.add_argument("--aws-ca", default="")
    p.add_argument("--batch-ms", type=int, default=1000)
    a = p.parse_args()

    gw = Gateway(httpx.Client(base_url=a.simulator, timeout=3), a.agreement, a.pseudonym_key, a.edge_node)
    gw.refresh()
    publish = (
        aws_publisher(a.aws_endpoint, a.edge_node, a.aws_cert, a.aws_key, a.aws_ca) if a.uplink == "aws" else None
    )
    ingest = httpx.Client(base_url=a.ingest, timeout=5)
    print(f"gateway {a.edge_node}: {len(gw.devices)} devices, uplink {a.uplink}")
    while True:
        gw.poll()
        out = gw.flush_mqtt(publish) if publish else gw.flush_ingest(ingest, a.edge_key)
        if out is None:
            print(f"uplink down, buffering {len(gw.buffer)} readings")
        time.sleep(a.batch_ms / 1000)


if __name__ == "__main__":
    main()
