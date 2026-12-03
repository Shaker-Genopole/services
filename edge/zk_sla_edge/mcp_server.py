"""MCP server exposing the edge services of the ZK-SLA platform to LLM agents.

    EDGE_SIMULATOR_URL=http://127.0.0.1:5000 API_URL=http://localhost:8080 \
    API_TOKEN=<jwt> BRIDGE_URL=http://localhost:8082 BRIDGE_API_KEY=... \
        python -m zk_sla_edge.mcp_server            # stdio transport

The tools mirror what a ward operator asks an agent (as in llm-access):
inspect devices, read a sensor, put a device to sleep to save battery, and
check whether the SLA still holds. Fault injection is for test benches only
and is disabled unless EDGE_ALLOW_FAULTS=1. The tools see device names inside
the hospital edge; nothing they return is sent upstream by this server.
"""

from __future__ import annotations

import os
import time
from typing import Any

import httpx
from mcp.server.mcpserver import MCPServer

mcp = MCPServer(
    "zk-sla-edge",
    instructions=(
        "Hospital edge devices under zero-knowledge SLAs. Read device state before acting. "
        "Sleeping a device lowers its availability and can breach the SLA: check sla_status first."
    ),
)


class Clients:
    def __init__(self, simulator: httpx.Client, api: httpx.Client | None, bridge: httpx.Client | None):
        self.simulator = simulator
        self.api = api
        self.bridge = bridge


_clients: Clients | None = None


def clients() -> Clients:
    global _clients
    if _clients is None:
        api_url, bridge_url = os.environ.get("API_URL"), os.environ.get("BRIDGE_URL")
        _clients = Clients(
            httpx.Client(base_url=os.environ.get("EDGE_SIMULATOR_URL", "http://127.0.0.1:5000"), timeout=5),
            httpx.Client(
                base_url=api_url,
                timeout=10,
                headers={"authorization": f"Bearer {os.environ.get('API_TOKEN', '')}"},
            )
            if api_url
            else None,
            httpx.Client(
                base_url=bridge_url,
                timeout=10,
                headers={"authorization": f"Bearer {os.environ.get('BRIDGE_API_KEY', '')}"},
            )
            if bridge_url
            else None,
        )
    return _clients


def use_clients(c: Clients) -> None:
    """Injects clients (tests, embedding)."""
    global _clients
    _clients = c


def _json(res: httpx.Response) -> dict[str, Any]:
    body = res.json()
    if res.status_code >= 400:
        return {"error": body.get("error", f"HTTP {res.status_code}"), "status": res.status_code}
    return body


@mcp.tool()
def list_devices(ward: str | None = None) -> dict[str, Any]:
    """List the edge devices (kind, ward, battery, connectivity, sleep and fault state)."""
    body = _json(clients().simulator.get("/api/devices"))
    devices = body.get("devices", [])
    if ward:
        devices = [d for d in devices if d.get("ward") == ward]
    return {"devices": devices, "source": body.get("source")}


@mcp.tool()
def device_capability(device_id: str) -> dict[str, Any]:
    """Everything known about one device: position, sampling interval, battery, state."""
    return _json(clients().simulator.get(f"/api/devices/{device_id}/device/capability"))


@mcp.tool()
def read_sensor(device_id: str) -> dict[str, Any]:
    """Take one reading now (value, sampling time, battery). Fails if the device is asleep or offline."""
    return _json(clients().simulator.get(f"/api/devices/{device_id}/core/reading"))


@mcp.tool()
def set_sleep(device_id: str, sleeping: bool) -> dict[str, Any]:
    """Put a device to sleep (saves battery, stops sampling) or wake it up."""
    return _json(clients().simulator.post(f"/api/devices/{device_id}/core/sleep", json={"sleeping": sleeping}))


@mcp.tool()
def inject_fault(device_id: str, mode: str, rate: float = 0.0, delay_ms: int = 0) -> dict[str, Any]:
    """Test benches only: make a device go 'offline', 'drop' samples at `rate`, 'delay' them, or 'none'."""
    if os.environ.get("EDGE_ALLOW_FAULTS") != "1":
        return {"error": "fault injection is disabled (set EDGE_ALLOW_FAULTS=1 on a test bench)"}
    return _json(
        clients().simulator.post(
            f"/api/devices/{device_id}/fault", json={"mode": mode, "rate": rate, "delay_ms": delay_ms}
        )
    )


@mcp.tool()
def sla_status() -> dict[str, Any]:
    """Platform KPIs: compliance rate, proving and verification times, telemetry latency, gas."""
    api = clients().api
    if api is None:
        return {"error": "API_URL is not configured"}
    return _json(api.get("/api/kpis"))


@mcp.tool()
def device_availability(agreement_id: str, window_minutes: int = 60) -> dict[str, Any]:
    """Connection availability per device over the last window, from AWS IoT lifecycle events."""
    bridge = clients().bridge
    if bridge is None:
        return {"error": "BRIDGE_URL is not configured"}
    now = int(time.time() * 1000)
    return _json(
        bridge.get(
            "/iot/availability",
            params={"agreementId": agreement_id, "from": now - window_minutes * 60_000, "to": now},
        )
    )


@mcp.tool()
def sleep_impact(device_id: str, minutes: int, period_minutes: int = 2) -> dict[str, Any]:
    """Estimate how many samples a sleep of `minutes` removes from one SLA period, before doing it."""
    d = device_capability(device_id)
    if "error" in d:
        return d
    per_period = int(period_minutes * 60 / float(d["interval_sec"]))
    lost = min(per_period, int(min(minutes, period_minutes) * 60 / float(d["interval_sec"])))
    return {
        "device_id": device_id,
        "expected_per_period": per_period,
        "lost_per_period": lost,
        "availability_after_bp": 0 if per_period == 0 else (per_period - lost) * 10_000 // per_period,
    }


def main() -> None:
    mcp.run()


if __name__ == "__main__":
    main()
