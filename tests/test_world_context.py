"""The Agent-facing world projection keeps ruled-out paths visible."""
from __future__ import annotations

import time
from datetime import UTC, datetime, timedelta

from harness.world import SQLiteWorldRepository, WorldRetriever
from harness.world import focus
from harness.world.context import WorldContextBuilder
from harness.world.models import (
    ActionRecord,
    Goal,
    Hypothesis,
    Observation,
    Provenance,
    WorldSnapshot,
)


def _snapshot(*hypotheses: Hypothesis) -> WorldSnapshot:
    snapshot = WorldSnapshot()
    snapshot.goals["goal-1"] = Goal(
        id="goal-1",
        description="Find the flag on the authorized target",
        status="active",
    )
    for hypothesis in hypotheses:
        snapshot.hypotheses[hypothesis.id] = hypothesis
    return snapshot


def _hypothesis(
    identifier: str,
    *,
    status: str,
    observed_at: datetime | None = None,
    trust: str = "evidence",
    blocked_by: tuple[str, ...] = (),
) -> Hypothesis:
    return Hypothesis(
        id=identifier,
        statement=f"statement for {identifier}",
        confidence=0.5,
        status=status,
        observed_at=observed_at,
        blocked_by=list(blocked_by),
        provenance=Provenance(actor="harness", epistemic_status=trust),
    )


def test_agent_authored_negatives_are_not_rendered_as_ruled_out() -> None:
    snapshot = _snapshot(
        _hypothesis("h-verified", status="refuted", trust="verified"),
        _hypothesis("h-claimed", status="refuted", trust="claim"),
    )

    rendered = WorldContextBuilder().render(snapshot)

    ruled_out = rendered.split("## Ruled out", 1)[1].split("## Unconfirmed negatives", 1)[0]
    assert "h-verified" in ruled_out
    assert "h-claimed" not in ruled_out
    # The agent's own conclusion is still available, but labelled as re-openable.
    assert "## Unconfirmed negatives" in rendered
    unconfirmed = rendered.split("## Unconfirmed negatives", 1)[1].split("## Artifacts", 1)[0]
    assert "h-claimed" in unconfirmed
    assert "not verified facts" in unconfirmed


def test_ruled_out_hypotheses_are_rendered() -> None:
    snapshot = _snapshot(
        _hypothesis("h-open", status="open"),
        _hypothesis("h-refuted", status="refuted"),
        _hypothesis("h-superseded", status="superseded"),
    )

    rendered = WorldContextBuilder().render(snapshot)

    assert "## Ruled out" in rendered
    ruled_out = rendered.split("## Ruled out", 1)[1].split("## Artifacts", 1)[0]
    assert "h-refuted" in ruled_out
    assert "h-superseded" in ruled_out
    assert "h-open" not in ruled_out


def test_projection_without_ruled_out_paths_carries_no_section() -> None:
    snapshot = _snapshot(_hypothesis("h-open", status="open"))

    rendered = WorldContextBuilder().render(snapshot)

    assert "## Open hypotheses" in rendered
    assert "## Ruled out" not in rendered


def test_ruled_out_section_is_bounded_and_reports_omissions() -> None:
    base = datetime(2026, 1, 1, tzinfo=UTC)
    hypotheses = [
        _hypothesis(
            f"h-{index:02d}",
            status="refuted",
            observed_at=base + timedelta(minutes=index),
        )
        for index in range(12)
    ]
    builder = WorldContextBuilder(max_ruled_out=5)

    rendered = builder.render(_snapshot(*hypotheses))

    ruled_out = rendered.split("## Ruled out", 1)[1].split("## Artifacts", 1)[0]
    assert "h-11" in ruled_out
    assert "h-00" not in ruled_out
    assert "7 more ruled-out hypotheses omitted" in ruled_out


def test_budget_lines_render_inside_the_focus_block() -> None:
    """The Agent must be able to read what is left without spending a turn."""
    builder = WorldContextBuilder()
    snapshot = _snapshot()
    focus = builder.build_focus(snapshot, reference="solve it")

    rendered = builder.render(
        snapshot,
        focus=focus,
        budget=["wall_time 62% left (11m10s of 30m20s)", "tokens 80% left"],
    )

    lines = rendered.splitlines()
    assert lines[0] == "## Focus"
    budget_index = next(index for index, line in enumerate(lines) if line.startswith("budget:"))
    assert lines[budget_index] == "budget: wall_time 62% left (11m10s of 30m20s)"
    assert lines[budget_index + 1] == "budget: tokens 80% left"
    assert any(line.startswith("subgoal:") for line in lines)


def test_rendering_without_budget_lines_is_unchanged() -> None:
    builder = WorldContextBuilder()
    snapshot = _snapshot()
    focus = builder.build_focus(snapshot, reference="solve it")

    rendered = builder.render(snapshot, focus=focus)

    assert "budget:" not in rendered
    assert rendered.index("reference:") < rendered.index("subgoal:")


def _crowded_snapshot(
    *, bookkeeping: int = 30, findings: int = 3
) -> WorldSnapshot:
    """A run shape from the 2026-10-16 sweep: noise first, findings buried."""
    from datetime import UTC, datetime

    snapshot = _snapshot()
    stamp = datetime(2026, 10, 16, 10, 50, tzinfo=UTC)
    for index in range(bookkeeping):
        snapshot.observations[f"obs:tool:call-{index:03d}"] = Observation(
            id=f"obs:tool:call-{index:03d}",
            type="tool.execution",
            content={"status": "failed" if index % 10 == 0 else "succeeded", "tool": "bash"},
            confidence=1.0,
            source="harness.tool",
            provenance=Provenance(
                actor="harness",
                source="harness.tool",
                event_id=f"wevt_{index:032d}",
                source_event_id=f"pi-rpc:deadbeef:{index}:0",
                epistemic_status="evidence",
            ),
            observed_at=stamp,
        )
    for index in range(findings):
        snapshot.observations[f"finding-{index}"] = Observation(
            id=f"finding-{index}",
            type="finding",
            content={"detail": f"semantic finding number {index}"},
            confidence=0.9,
            provenance=Provenance(actor="agent:solver", epistemic_status="claim"),
            observed_at=stamp,
        )
    for index in range(20):
        snapshot.actions[f"action:call-{index:03d}"] = ActionRecord(
            id=f"action:call-{index:03d}",
            type="bash",
            status="failed" if index == 3 else "succeeded",
            attributes={
                "duration_ms": 1000 + index,
                "provenance": {"actor": "agent:solver", "event_id": "wevt_x"},
            },
        )
    return snapshot


def test_bookkeeping_does_not_crowd_out_semantic_findings() -> None:
    builder = WorldContextBuilder()
    snapshot = _crowded_snapshot()

    rendered = builder.render(snapshot)

    for index in range(3):
        assert f"finding-{index}" in rendered
    assert "30 tool executions omitted; 3 failed" in rendered
    assert "obs:tool:call-000" not in rendered


def test_projection_drops_provenance_identifiers() -> None:
    builder = WorldContextBuilder()
    snapshot = _crowded_snapshot(bookkeeping=1)

    rendered = builder.render(snapshot)

    assert "wevt_" not in rendered
    assert "pi-rpc:" not in rendered
    assert "epistemic_status" in rendered


def test_actions_render_as_a_tally_with_a_bounded_tail() -> None:
    builder = WorldContextBuilder()
    snapshot = _crowded_snapshot(bookkeeping=1)

    rendered = builder.render(snapshot)

    assert "20 recorded: 1 failed, 19 succeeded" in rendered
    assert "12 earlier calls omitted" in rendered
    assert rendered.count("[bash]") >= 8


def _signal(type_name: str, *, trust: str = "evidence") -> Observation:
    return Observation(
        id=f"signal-{type_name}",
        type=type_name,
        content={},
        confidence=1.0,
        provenance=Provenance(actor="harness", epistemic_status=trust),
    )


def test_new_credential_reopens_only_the_blocked_hypothesis() -> None:
    snapshot = _snapshot(
        _hypothesis(
            "h-blocked",
            status="refuted",
            blocked_by=("missing_credential",),
        ),
        _hypothesis(
            "h-unrelated",
            status="refuted",
            blocked_by=("missing_session",),
        ),
    )
    snapshot.observations["obs-credential"] = _signal("credential.access")

    rendered = WorldContextBuilder().render(snapshot)

    re_opened = rendered.split("## Re-opened hypotheses", 1)[1].split("## Goals", 1)[0]
    assert "h-blocked" in re_opened
    assert "h-unrelated" not in re_opened
    ruled_out = rendered.split("## Ruled out", 1)[1].split("## Artifacts", 1)[0]
    assert "h-blocked" not in ruled_out
    assert "h-unrelated" in ruled_out


def test_agent_claimed_capability_does_not_reopen_a_hypothesis() -> None:
    snapshot = _snapshot(
        _hypothesis(
            "h-blocked",
            status="refuted",
            blocked_by=("missing_credential",),
        )
    )
    snapshot.observations["obs-claim"] = _signal("credential.access", trust="claim")

    rendered = WorldContextBuilder().render(snapshot)

    assert "## Re-opened hypotheses" not in rendered
    assert "h-blocked" in rendered


def test_reactivation_requires_a_declared_blocker() -> None:
    snapshot = _snapshot(_hypothesis("h-refuted", status="refuted"))
    snapshot.observations["obs-credential"] = _signal("credential.access")

    rendered = WorldContextBuilder().render(snapshot)

    assert "## Re-opened hypotheses" not in rendered


def test_observations_carry_readable_evidence_labels() -> None:
    snapshot = _snapshot()
    for type_name in (
        "network.service",
        "web.technology",
        "web.vulnerability",
        "credential.access",
    ):
        snapshot.observations[f"obs-{type_name}"] = _signal(type_name)
    snapshot.observations["obs-verified"] = _signal("finding", trust="verified")

    rendered = WorldContextBuilder().render(snapshot)

    for label in ("surface", "version-match", "confirmed-vuln", "credential", "verified"):
        assert f"[{label}]" in rendered



def _world_with_history(path) -> SQLiteWorldRepository:
    world = SQLiteWorldRepository(path / "world.db")
    for index in range(12):
        world.upsert(
            "observation",
            Observation(
                id=f"obs-{index}",
                type="note",
                content={"summary": f"finding number {index} about the admin endpoint"},
            ),
            actor="harness",
        )
        world.upsert(
            "hypothesis",
            Hypothesis(
                id=f"hyp-{index}",
                statement=f"the service number {index} is unauthenticated",
                confidence=0.3 + index / 100,
            ),
            actor="agent:test",
        )
    return world


def test_projection_derives_each_records_text_once_and_keeps_only_live_records(
    tmp_path, monkeypatch
) -> None:
    """An unchanged record keeps its label and tokens from one render to the next.

    The projection is rebuilt on every agent event, and every record used to be
    serialized, tokenized and labelled again each time, so the cost of one
    event grew with the whole history. Text is now kept per record identity,
    which is only sound while a changed record arrives as a new object and the
    kept text never outlives the snapshot it was derived from.
    """
    world = _world_with_history(tmp_path)
    builder = WorldContextBuilder()
    calls = {"serialized": 0, "labelled": 0}
    real_serialize = WorldRetriever._serialized
    real_label = focus._label

    def counting_serialize(value):
        calls["serialized"] += 1
        return real_serialize(value)

    def counting_label(kind, record):
        calls["labelled"] += 1
        return real_label(kind, record)

    monkeypatch.setattr(WorldRetriever, "_serialized", staticmethod(counting_serialize))
    monkeypatch.setattr(focus, "_label", counting_label)

    def render(snapshot, query):
        return builder.render(
            snapshot, query=query, focus=builder.build_focus(snapshot, reference=query)
        )

    snapshot = world.readonly_snapshot
    render(snapshot, "admin endpoint")
    assert calls["serialized"] == 24, "a cold projection serializes every valid record once"
    assert calls["labelled"] > 24

    # The same records again: nothing is derived except the labels of the few
    # items the focus cut keeps.
    calls.update(serialized=0, labelled=0)
    render(snapshot, "admin endpoint")
    assert calls["serialized"] == 0, "an unchanged record is not serialized again"
    focus_set = builder.build_focus(snapshot, reference="admin endpoint")
    assert calls["serialized"] == 0
    assert calls["labelled"] <= 2 * (len(focus_set.established) + len(focus_set.unknowns))

    # A changed record is a new object under the same id: only its text is
    # derived again, the ranking follows the new content, and the text of the
    # record it replaced is dropped.
    world.upsert(
        "observation",
        Observation(id="obs-3", type="note", content={"summary": "bravo finding"}),
        actor="harness",
    )
    snapshot = world.readonly_snapshot
    calls.update(serialized=0, labelled=0)
    render(snapshot, "bravo")
    assert calls["serialized"] == 1
    assert builder.retriever.retrieve(snapshot, query="bravo")["observations"][0].id == "obs-3"
    assert len(builder.retriever._record_tokens) == 24
    assert len(builder.focus_builder._record_text) == 24


def test_projection_drops_a_record_that_expires_between_renders(tmp_path) -> None:
    """Reused text never keeps a record visible past its validity window."""
    world = _world_with_history(tmp_path)
    expires = datetime.now(UTC) + timedelta(milliseconds=300)
    world.upsert(
        "observation",
        Observation(
            id="obs-temp",
            type="note",
            content={"summary": "ephemeral marker for the zebra service"},
            expires_at=expires,
        ),
        actor="harness",
    )
    world.upsert(
        "hypothesis",
        Hypothesis(
            id="hyp-temp",
            statement="the zebra service is unauthenticated",
            confidence=0.2,
            expires_at=expires,
        ),
        actor="agent:test",
    )
    builder = WorldContextBuilder()
    snapshot = world.readonly_snapshot  # the same object both times: warm text

    def visible():
        focus_set = builder.build_focus(snapshot, reference="zebra")
        rendered = builder.render(snapshot, query="zebra", focus=focus_set)
        named = {item.id for item in (*focus_set.established, *focus_set.unknowns)}
        return "ephemeral" in rendered, named & {"obs-temp", "hyp-temp"}

    assert visible() == (True, {"obs-temp", "hyp-temp"})
    time.sleep(max(0.0, (expires - datetime.now(UTC)).total_seconds()) + 0.05)
    assert visible() == (False, set())
