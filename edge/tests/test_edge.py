import json
from pathlib import Path

import httpx
import pytest

from zk_sla_edge import mcp_server, pseudonymize
from zk_sla_edge.devices import Fleet
from zk_sla_edge.gateway import Gateway
from zk_sla_edge.simulator import create_app

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT.parent / "data"


class FlaskTransport(httpx.BaseTransport):
    """Routes httpx requests into a Flask test client."""

    def __init__(self, app):
        self.client = app.test_client()

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        r = self.client.open(
            request.url.raw_path.decode(),
            method=request.method,
            data=request.content,
            headers=dict(request.headers),
        )
        return httpx.Response(r.status_code, content=r.data, headers={"content-type": r.content_type})


@pytest.fixture
def fleet():
    return Fleet.from_yaml(ROOT / "devices.yaml", DATA if DATA.exists() else None)


@pytest.fixture
def sim(fleet):
    return httpx.Client(transport=FlaskTransport(create_app(fleet, clock=lambda: 1_700_000_000_000)), base_url="http://sim")


def test_pseudonym_matches_typescript_shared_utils():
    # vector from @zk-sla/shared-utils pseudonymize('ecg-icu-bed-03', 'pseudonym-key-0123456789')
    assert pseudonymize("ecg-icu-bed-03", "pseudonym-key-0123456789") == "2b64e8b0edb1d5f9231eaa5b94a212f4"


def test_simulator_serves_readings_and_honours_sleep(sim):
    devices = sim.get("/api/devices").json()["devices"]
    assert {d["kind"] for d in devices} >= {"ecg", "spo2", "cgm"}
    r = sim.get("/api/devices/ecg-icu-bed-03/core/reading")
    assert r.status_code == 200 and r.json()["sampledAt"] == 1_700_000_000_000
    sim.post("/api/devices/ecg-icu-bed-03/core/sleep", json={"sleeping": True})
    assert sim.get("/api/devices/ecg-icu-bed-03/core/reading").status_code == 503
    assert sim.get("/api/devices/nope/core/reading").status_code == 404


def test_faults_break_delivery_and_timing(sim):
    sim.post("/api/devices/spo2-icu-bed-03/fault", json={"mode": "delay", "delay_ms": 2500})
    assert sim.get("/api/devices/spo2-icu-bed-03/core/reading").json()["sampledAt"] == 1_700_000_000_000 - 2500
    sim.post("/api/devices/spo2-icu-bed-03/fault", json={"mode": "offline"})
    assert sim.get("/api/devices/spo2-icu-bed-03/core/reading").status_code == 503
    assert sim.post("/api/devices/spo2-icu-bed-03/fault", json={"mode": "explode"}).status_code == 400


def test_kaggle_replay_when_data_present(fleet):
    if not DATA.exists():
        pytest.skip("Kaggle CSVs not fetched")
    assert fleet.source == "kaggle"
    r = fleet.read("temp-ward-b-07", 1)
    assert 30 < r["value"] < 45


def test_gateway_sends_pseudonyms_only(sim):
    t = [1_700_000_000.0]
    gw = Gateway(sim, "sla-1", "pseudonym-key-0123456789", "edge-icu", clock=lambda: t[0])
    gw.refresh()
    assert gw.poll() == 5
    assert gw.poll() == 0  # nothing due yet
    t[0] += 2
    assert gw.poll() == 1  # only the 2 s ECG
    batch = gw.ingest_batch()
    text = json.dumps(batch)
    assert "ecg-icu-bed-03" not in text and "192.168" not in text
    assert pseudonymize("ecg-icu-bed-03", "pseudonym-key-0123456789") in text

    seen = []
    ingest = httpx.Client(
        transport=httpx.MockTransport(lambda req: seen.append(json.loads(req.content)) or httpx.Response(202, json={"accepted": 6})),
        base_url="http://ingest",
    )
    assert gw.flush_ingest(ingest, "k" * 16) == 6
    assert not gw.buffer and seen[0]["edgeNodeId"] == "edge-icu"


def test_gateway_buffers_while_uplink_down(sim):
    gw = Gateway(sim, "sla-1", "k" * 24, "edge-icu", clock=lambda: 1.0)
    gw.refresh()
    gw.poll()
    down = httpx.Client(transport=httpx.MockTransport(lambda req: httpx.Response(503)), base_url="http://ingest")
    assert gw.flush_ingest(down, "k" * 16) is None
    assert len(gw.buffer) == 5


def test_mcp_tools_drive_the_fleet(sim, monkeypatch):
    kpis = httpx.Client(transport=httpx.MockTransport(lambda req: httpx.Response(200, json={"complianceRate": 0.98})), base_url="http://api")
    mcp_server.use_clients(mcp_server.Clients(sim, kpis, None))
    assert len(mcp_server.list_devices(ward="icu")["devices"]) == 2
    assert mcp_server.read_sensor("cgm-ward-b-07")["kind"] == "cgm"
    impact = mcp_server.sleep_impact("ecg-icu-bed-03", minutes=1, period_minutes=2)
    assert impact == {"device_id": "ecg-icu-bed-03", "expected_per_period": 60, "lost_per_period": 30, "availability_after_bp": 5000}
    assert mcp_server.set_sleep("ecg-icu-bed-03", True)["sleeping"] is True
    assert "error" in mcp_server.read_sensor("ecg-icu-bed-03")
    assert mcp_server.sla_status() == {"complianceRate": 0.98}
    assert "error" in mcp_server.device_availability("sla-1")
    monkeypatch.delenv("EDGE_ALLOW_FAULTS", raising=False)
    assert "disabled" in mcp_server.inject_fault("bp-ward-b-07", "offline")["error"]
    monkeypatch.setenv("EDGE_ALLOW_FAULTS", "1")
    assert mcp_server.inject_fault("bp-ward-b-07", "offline")["wifi_connected"] is False


def test_mcp_server_registers_its_tools():
    import asyncio

    names = {t.name for t in asyncio.run(mcp_server.mcp.list_tools())}
    assert names == {
        "list_devices",
        "device_capability",
        "read_sensor",
        "set_sleep",
        "inject_fault",
        "sla_status",
        "device_availability",
        "sleep_impact",
    }
