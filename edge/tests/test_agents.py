"""The feedback control loop over the real MCP server, with a scripted stand-in for the model.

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
        turns = self.script.get(role.name, [])
        # a list of turns gives one script per round; a flat list repeats every round
        if turns and isinstance(turns[0], list):
            turns = turns[min(sum(1 for n, _ in self.calls if n == role.name) - 1, len(turns) - 1)]
        text = ""
        for name, args in turns:
            text = str(await self.tools[name].call(args))
        return SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text=text)])


class ScriptedModel:
    def __init__(self, script):
        self.script, self.calls, self.kwargs = script, [], []
        self.beta = SimpleNamespace(messages=SimpleNamespace(tool_runner=self._runner))

    def _runner(self, **kwargs):
        self.kwargs.append(kwargs)
        return ScriptedRunner(self.script, kwargs["tools"], kwargs, self.calls)


def test_roles_never_hold_write_tools():
    for role in agents.ROLES.values():
        assert not role.tools & agents.WRITE_TOOLS


def test_loop_actuates_only_verified_steps_then_converges(sim):  # noqa: F811
    kpis = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(200, json={"complianceRate": 0.99})), base_url="http://api")
    mcp_server.use_clients(mcp_server.Clients(sim, kpis, None))
    plan = [
        {"action": "set_sleep", "device_id": "temp-ward-b-07", "sleeping": True, "reason": "night, stable patient"},
        {"action": "set_sleep", "device_id": "ecg-icu-bed-03", "sleeping": True, "reason": "save battery"},
    ]
    model = ScriptedModel(
        {
            "sense": [("list_devices", {"ward": "ward-b"}), ("read_sensor", {"device_id": "temp-ward-b-07"})],
            # round 1 corrects the error; round 2 measures again and finds none left
            "control": [
                [("submit_plan", {"steps": plan, "summary": "sleep idle sensors overnight"})],
                [("submit_plan", {"steps": [], "summary": "no error left"})],
            ],
            "verify": [
                ("sleep_impact", {"device_id": "ecg-icu-bed-03", "minutes": 60}),
                ("submit_verdict", {"approved": [0], "rejected": [{"index": 1, "reason": "ECG availability below SLA"}]}),
            ],
        }
    )

    async def run():
        async with Client(mcp_server.mcp) as session:
            return await agents.control_loop("night mode for ward B", model, session)

    out = asyncio.run(run())
    assert out.converged and len(out.rounds) == 2
    first, second = out.rounds
    # Sense read a real dataset row through the MCP server
    assert "temperature" in first.measurement
    assert [s.device_id for s in first.plan] == ["temp-ward-b-07", "ecg-icu-bed-03"]
    assert first.approved == [0] and first.rejected[0].index == 1
    assert [e["device_id"] for e in first.actuated] == ["temp-ward-b-07"] and not first.actuated[0]["error"]
    assert mcp_server.device_capability("temp-ward-b-07")["sleeping"] is True
    assert mcp_server.device_capability("ecg-icu-bed-03")["sleeping"] is False
    # the second round started from the feedback of the first and acted on nothing
    assert second.plan == [] and second.actuated == []
    # least privilege: what each role was given
    given = dict(model.calls)
    assert given["sense"] == sorted(agents.READ_TOOLS)
    assert "submit_plan" in given["control"] and "set_sleep" not in given["control"]
    assert "submit_verdict" in given["verify"] and not set(given["verify"]) & agents.WRITE_TOOLS
    assert all(k["model"] == "claude-opus-5-5" and k["fallbacks"] == "default" for k in model.kwargs)


def test_loop_stops_when_nothing_passes_verification(sim):  # noqa: F811
    mcp_server.use_clients(mcp_server.Clients(sim, None, None))
    step = {"action": "set_sleep", "device_id": "ecg-icu-bed-03", "sleeping": True, "reason": "save battery"}
    model = ScriptedModel(
        {
            "control": [("submit_plan", {"steps": [step], "summary": "sleep the ECG"})],
            "verify": [("submit_verdict", {"approved": [], "rejected": [{"index": 0, "reason": "below SLA"}]})],
        }
    )

    async def run():
        async with Client(mcp_server.mcp) as session:
            return await agents.control_loop("save battery", model, session)

    out = asyncio.run(run())
    assert not out.converged and len(out.rounds) == 1 and out.rounds[0].actuated == []
    assert mcp_server.device_capability("ecg-icu-bed-03")["sleeping"] is False
