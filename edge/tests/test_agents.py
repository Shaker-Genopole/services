"""The agent pipeline over the real MCP server, with a scripted stand-in for Claude.

The stand-in plays the part of the model only: it picks tools and arguments. Tool
conversion, the MCP calls, validation gating and execution are the real code.
"""

import asyncio
from types import SimpleNamespace

import httpx
import pytest

pytest.importorskip("anthropic")
from mcp.client.client import Client  # noqa: E402

from zk_sla_edge import agents, mcp_server  # noqa: E402

from .test_edge import fleet, sim  # noqa: F401,E402  (fixtures)


class ScriptedRunner:
    def __init__(self, script, tools, kwargs, calls):
        self.script, self.tools, self.kwargs, self.calls = script, {t.name: t for t in tools}, kwargs, calls

    async def until_done(self):
        role = next(r for r in agents.ROLES.values() if r.system == self.kwargs["system"])
        self.calls.append((role.name, sorted(self.tools)))
        text = ""
        for name, args in self.script.get(role.name, []):
            text = str(await self.tools[name].call(args))
        return SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text=text)])


class ScriptedClaude:
    def __init__(self, script):
        self.script, self.calls, self.kwargs = script, [], []
        self.beta = SimpleNamespace(messages=SimpleNamespace(tool_runner=self._runner))

    def _runner(self, **kwargs):
        self.kwargs.append(kwargs)
        return ScriptedRunner(self.script, kwargs["tools"], kwargs, self.calls)


def test_roles_never_hold_write_tools():
    for role in agents.ROLES.values():
        assert not role.tools & agents.WRITE_TOOLS


def test_pipeline_executes_only_validated_steps(sim):  # noqa: F811
    kpis = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(200, json={"complianceRate": 0.99})), base_url="http://api")
    mcp_server.use_clients(mcp_server.Clients(sim, kpis, None))
    plan = [
        {"action": "set_sleep", "device_id": "temp-ward-b-07", "sleeping": True, "reason": "night, stable patient"},
        {"action": "set_sleep", "device_id": "ecg-icu-bed-03", "sleeping": True, "reason": "save battery"},
    ]
    claude = ScriptedClaude(
        {
            "monitor": [("list_devices", {"ward": "ward-b"}), ("read_sensor", {"device_id": "temp-ward-b-07"})],
            "orchestrator": [("submit_plan", {"steps": plan, "summary": "sleep idle sensors overnight"})],
            "validator": [
                ("sleep_impact", {"device_id": "ecg-icu-bed-03", "minutes": 60}),
                ("submit_verdict", {"approved": [0], "rejected": [{"index": 1, "reason": "ECG availability below SLA"}]}),
            ],
        }
    )

    async def run():
        async with Client(mcp_server.mcp) as session:
            return await agents.orchestrate("night mode for ward B", claude, session)

    out = asyncio.run(run())
    # the monitor read a real dataset row through the MCP server
    assert '"kind":"temperature"' in out.report.replace(" ", "") or "temperature" in out.report
    assert [s.device_id for s in out.plan] == ["temp-ward-b-07", "ecg-icu-bed-03"]
    assert out.approved == [0] and out.rejected[0].index == 1
    assert [e["device_id"] for e in out.executed] == ["temp-ward-b-07"] and not out.executed[0]["error"]
    assert mcp_server.device_capability("temp-ward-b-07")["sleeping"] is True
    assert mcp_server.device_capability("ecg-icu-bed-03")["sleeping"] is False
    # least privilege: what each role was given
    given = dict(claude.calls)
    assert given["monitor"] == sorted(agents.READ_TOOLS)
    assert "submit_plan" in given["orchestrator"] and "set_sleep" not in given["orchestrator"]
    assert "submit_verdict" in given["validator"] and not set(given["validator"]) & agents.WRITE_TOOLS
    assert all(k["model"] == "claude-opus-5-5" and k["fallbacks"] == "default" for k in claude.kwargs)
