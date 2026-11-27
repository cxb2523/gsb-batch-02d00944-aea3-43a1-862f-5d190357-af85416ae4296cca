"""Session-scoped action ID idempotency and concurrent submission regressions."""

import asyncio
from pathlib import Path

from core.config import settings
from logic.engine import GameEngine, GameState, IDLE_ACTION
from logic.transcript import GameTranscript
from support import FakeResolver, FakeSender
from test_engine import authenticate, payload


class GatedResolver(FakeResolver):
    """Fake resolver whose preflight can be paused to force interleaving."""

    def __init__(self) -> None:
        """Track preflight calls and provide a release gate."""
        super().__init__()
        self.preflight_calls = 0
        self.entered = asyncio.Event()
        self.release = asyncio.Event()
        self.block = False

    async def preflight_round(self, actions, current_state=""):
        """Record the attempt and optionally wait for an explicit release."""
        self.preflight_calls += 1
        self.last_preflight = dict(actions)
        if self.block:
            self.entered.set()
            await self.release.wait()


async def build_game(
    tmp_path: Path, names: int = 2
) -> tuple[GameEngine, FakeSender, GatedResolver]:
    """Build a started game with the host plus one or two players."""
    sender = FakeSender()
    resolver = GatedResolver()
    engine = GameEngine(sender, resolver)
    engine.transcript = GameTranscript(tmp_path / "logs")
    await authenticate(engine, "host", name="Host", password=settings.server.host_password)
    await engine.process_payload("host", payload("scenario_init", scenario="A sealed gate."))
    await engine.wait_for_inference()
    for index in range(names - 1):
        await authenticate(
            engine,
            f"player{index}",
            name=f"Player{index}",
            password=settings.server.player_password,
        )
    await engine.process_payload("host", payload("start_game"))
    await engine.wait_for_inference()
    return engine, sender, resolver


def id_payload(engine, client_id, action, action_id, round_number=None, **extra):
    """Build an action payload scoped to the engine's session and round."""
    return payload(
        "action",
        action=action,
        action_id=action_id,
        session_id=engine.session_id,
        round_number=(engine.round_counter + 1 if round_number is None else round_number),
        **extra,
    )


def errors(sender):
    """Return error messages sent to any client."""
    return [event.payload["msg"] for event in sender.events_of_type("error")]


def test_resend_same_id_returns_original_acceptance_without_duplicate(tmp_path):
    """A retried ID acknowledges the first acceptance instead of buffering again."""

    async def run():
        engine, sender, resolver = await build_game(tmp_path)
        action = id_payload(engine, "host", "Open the gate", "act-1")
        await engine.process_payload("host", action)
        queue_before = list(engine.turn_queue)
        buffer_before = dict(engine.round_buffer)
        echoes_before = len(sender.events_of_type("action_echo"))

        await engine.process_payload("host", action)
        assert engine.round_buffer == buffer_before
        assert list(engine.turn_queue) == queue_before
        assert len(sender.events_of_type("action_echo")) == echoes_before
        acknowledgements = [
            event
            for event in sender.events_of_type("action_accepted")
            if event.payload["action_id"] == "act-1"
        ]
        assert len(acknowledgements) == 2
        assert acknowledgements[0].payload == acknowledgements[1].payload

        await engine.process_payload(
            "player0", id_payload(engine, "player0", "Keep watch", "act-2")
        )
        await engine.wait_for_inference()
        assert engine.round_counter == 1
        assert engine.round_buffer == {}
        # The settled round cannot be revived by replaying its old ID.
        await engine.process_payload("host", action)
        assert engine.round_buffer == {}
        assert engine.round_counter == 1
        assert engine.state is GameState.ACTIVE_TURN
        await engine.shutdown()

    asyncio.run(run())


def test_same_id_for_different_action_or_round_is_rejected(tmp_path):
    """One ID is immutable: other text, another round or session must fail."""

    async def run():
        engine, sender, _ = await build_game(tmp_path)
        await engine.process_payload("host", id_payload(engine, "host", "Wait", "same-id"))
        await engine.process_payload("host", id_payload(engine, "host", "Run", "same-id"))
        assert "different action" in errors(sender)[-1]
        assert engine.round_buffer["host"] == "Wait"

        await engine.process_payload("player0", id_payload(engine, "player0", "Watch", "player-id"))
        await engine.wait_for_inference()
        assert engine.round_counter == 1
        # Reusing the settled ID for the next round (even with identical text).
        await engine.process_payload(
            "host", id_payload(engine, "host", "Wait", "same-id", round_number=2)
        )
        assert "another round" in errors(sender)[-1]
        # A free ID from a different session must not be accepted in this one.
        await engine.process_payload(
            "host",
            payload(
                "action",
                action="Wait",
                action_id="foreign-id",
                session_id="another-session",
                round_number=2,
            ),
        )
        assert "another session" in errors(sender)[-1]
        assert engine.round_buffer == {}
        await engine.shutdown()

    asyncio.run(run())


def test_old_id_from_a_settled_round_cannot_enter_the_next_round(tmp_path):
    """Cross-round reuse re-acknowledges only the exact settled action."""

    async def run():
        engine, sender, _ = await build_game(tmp_path)
        old = id_payload(engine, "host", "Light the torch", "round-one-id")
        await engine.process_payload("host", old)
        await engine.process_payload(
            "player0", id_payload(engine, "player0", "Listen", "player-one")
        )
        await engine.wait_for_inference()
        assert engine.round_counter == 1

        # Exact replay of the settled action is still an acknowledgment, not work.
        await engine.process_payload("host", old)
        assert engine.round_buffer == {}
        assert engine.round_counter == 1
        assert engine.state is GameState.ACTIVE_TURN

        # The same text with the old ID but claiming the new round is conflicting.
        await engine.process_payload(
            "host", id_payload(engine, "host", "Light the torch", "round-one-id", round_number=2)
        )
        assert "another round" in errors(sender)[-1]
        assert engine.round_buffer == {}
        await engine.shutdown()

    asyncio.run(run())


def test_idle_injection_keeps_one_slot_and_never_overwrites_accepted_action(tmp_path):
    """Disconnect idle fills only a missing slot and leaves dedup records intact."""

    async def run():
        engine, sender, resolver = await build_game(tmp_path)
        host_action = id_payload(engine, "host", "Hold the door", "host-accepted")
        await engine.process_payload("host", host_action)
        assert engine.round_buffer == {"host": "Hold the door"}
        assert engine.active_player_id == "player0"

        # The active player drops; exactly one idle fills their slot, the already
        # accepted host action is preserved, and the round resolves once.
        await engine.handle_disconnect("player0")
        await engine.wait_for_inference()
        assert resolver.rounds == 1
        assert engine.round_counter == 1
        assert engine.round_buffer == {}
        update = sender.events_of_type("state_update")[-1].payload
        assert update["submitted_actions"] == {"Host": "Hold the door"}
        assert update["player_resolutions"]["Player0"].endswith(IDLE_ACTION)
        # Idle injection is anonymous: it never creates an action ID record.
        assert {action_id for _, action_id in engine.accepted_actions} == {"host-accepted"}

        # Replaying the accepted ID after the idle-resolved round must not requeue.
        await engine.process_payload("host", host_action)
        assert engine.round_buffer == {}
        assert engine.round_counter == 1
        assert engine.state is GameState.ACTIVE_TURN
        await engine.shutdown()

    asyncio.run(run())


def test_duplicate_concurrent_submission_holds_one_turn_slot(tmp_path):
    """Two in-flight copies of one ID run preflight once and acknowledge both."""

    async def run():
        engine, sender, resolver = await build_game(tmp_path, names=3)
        action = id_payload(engine, "host", "Open the gate", "concurrent-id")
        resolver.block = True
        first = asyncio.create_task(engine.process_payload("host", action))
        await asyncio.wait_for(resolver.entered.wait(), 2)
        second = asyncio.create_task(engine.process_payload("host", action))
        await asyncio.sleep(0)
        resolver.release.set()
        await asyncio.wait_for(asyncio.gather(first, second), 2)

        assert resolver.preflight_calls == 1
        assert engine.round_buffer == {"host": "Open the gate"}
        assert list(engine.turn_queue).count("host") == 1
        assert len(sender.events_of_type("action_echo")) == 1
        assert len(sender.events_of_type("action_accepted")) == 2
        assert not sender.events_of_type("error")
        await engine.shutdown()

    asyncio.run(run())


def test_two_players_submitting_together_never_share_or_skip_a_slot(tmp_path):
    """Only the active player wins; the other can submit on its own turn."""

    async def run():
        engine, sender, resolver = await build_game(tmp_path)
        resolver.block = True
        active = asyncio.create_task(
            engine.process_payload("host", id_payload(engine, "host", "Open", "active-id"))
        )
        await asyncio.wait_for(resolver.entered.wait(), 2)
        off_turn = asyncio.create_task(
            engine.process_payload("player0", id_payload(engine, "player0", "Sneak", "off-turn-id"))
        )
        await asyncio.sleep(0)
        resolver.release.set()
        await asyncio.wait_for(asyncio.gather(active, off_turn), 2)

        assert engine.round_buffer == {"host": "Open"}
        assert "It is not your turn." in errors(sender)
        assert "off-turn-id" not in {key[1] for key in engine.accepted_actions}
        assert engine.round_counter == 0

        resolver.block = False
        await engine.process_payload(
            "player0", id_payload(engine, "player0", "Sneak", "off-turn-id")
        )
        await engine.wait_for_inference()
        assert engine.round_counter == 1
        assert resolver.rounds == 1
        update = sender.events_of_type("state_update")[-1].payload
        assert update["submitted_actions"] == {"Host": "Open", "Player0": "Sneak"}
        await engine.shutdown()

    asyncio.run(run())


def test_disconnect_during_preflight_uses_changed_presence_and_single_idle(tmp_path):
    """A stale in-flight action cannot launch a round for the old party."""

    async def run():
        engine, sender, resolver = await build_game(tmp_path, names=3)
        resolver.block = True
        submission = asyncio.create_task(
            engine.process_payload("host", id_payload(engine, "host", "Open", "stale-id"))
        )
        await asyncio.wait_for(resolver.entered.wait(), 2)
        await engine.handle_disconnect("player1")
        resolver.release.set()
        await asyncio.wait_for(submission, 2)

        # Presence changed mid-preflight, so the stale attempt is rejected and no
        # acceptance record or buffer entry survives it.
        assert "Party presence changed" in errors(sender)[-1]
        assert engine.round_buffer == {}
        assert ("host", "stale-id") not in engine.accepted_actions
        assert engine.round_counter == 0

        resolver.block = False
        await engine.process_payload("host", id_payload(engine, "host", "Open", "stale-id"))
        await engine.process_payload("player0", id_payload(engine, "player0", "Watch", "second-id"))
        await engine.wait_for_inference()
        assert engine.round_counter == 1
        assert resolver.rounds == 1
        update = sender.events_of_type("state_update")[-1].payload
        assert update["submitted_actions"] == {"Host": "Open", "Player0": "Watch"}
        assert update["player_resolutions"]["Player1"].endswith(IDLE_ACTION)
        assert len([key for key in engine.turn_queue if key == "player1"]) == 1
        assert update["round_number"] == 1
        await engine.shutdown()

    asyncio.run(run())


def test_reconnect_snapshot_exposes_only_current_or_settled_acceptances(tmp_path):
    """Snapshots bound their dedup payload while old IDs stay rejected server-side."""

    async def run():
        engine, sender, _ = await build_game(tmp_path)
        first = id_payload(engine, "host", "First", "round-1")
        await engine.process_payload("host", first)
        await engine.process_payload("player0", id_payload(engine, "player0", "Wait", "p1"))
        await engine.wait_for_inference()
        second = id_payload(engine, "host", "Second", "round-2")
        await engine.process_payload("host", second)
        await engine.process_payload("player0", id_payload(engine, "player0", "Walk", "p2"))
        await engine.wait_for_inference()
        assert engine.round_counter == 2

        snapshot = engine._snapshot_locked(engine.players["host"])
        assert [record["action_id"] for record in snapshot["accepted_actions"]] == ["round-2"]
        # Both records still exist, so neither can be replayed into round three.
        assert ("host", "round-1") in engine.accepted_actions
        await engine.process_payload(
            "host", id_payload(engine, "host", "First", "round-1", round_number=3)
        )
        assert engine.round_buffer == {}
        await engine.shutdown()

    asyncio.run(run())


def test_rejected_then_reconnected_retry_accepts_the_id_once(tmp_path):
    """A mid-submit disconnect rejects the attempt; rejoining resends the same ID."""

    async def run():
        engine, sender, resolver = await build_game(tmp_path, names=3)
        action = id_payload(engine, "host", "Force the lock", "retry-id")
        resolver.block = True
        submission = asyncio.create_task(engine.process_payload("host", action))
        await asyncio.wait_for(resolver.entered.wait(), 2)
        # Another party member leaves mid-preflight: the in-flight attempt is stale.
        await engine.handle_disconnect("player1")
        resolver.release.set()
        await asyncio.wait_for(submission, 2)
        assert "Party presence changed" in errors(sender)[-1]
        assert ("host", "retry-id") not in engine.accepted_actions

        # The host keeps the turn after the stale attempt is rejected, so the
        # client can resend the identical action under the same ID.
        assert engine.active_player_id == "host"
        resolver.block = False
        await engine.process_payload("host", action)
        assert engine.round_buffer == {"host": "Force the lock"}
        assert ("host", "retry-id") in engine.accepted_actions
        # A second resend acknowledges rather than buffering again.
        await engine.process_payload("host", action)
        assert engine.round_buffer == {"host": "Force the lock"}
        assert (
            len(
                [
                    e
                    for e in sender.events_of_type("action_echo")
                    if e.payload["action_id"] == "retry-id"
                ]
            )
            == 1
        )

        await engine.process_payload("player0", id_payload(engine, "player0", "Guard", "p-id"))
        await engine.wait_for_inference()
        assert engine.round_counter == 1
        update = sender.events_of_type("state_update")[-1].payload
        assert update["submitted_actions"] == {"Host": "Force the lock", "Player0": "Guard"}
        # The departed player's anonymous idle is never a reusable action record.
        assert update["player_resolutions"]["Player1"].endswith(IDLE_ACTION)
        assert {action_id for _, action_id in engine.accepted_actions} == {
            "retry-id",
            "p-id",
        }
        await engine.shutdown()

    asyncio.run(run())


def test_final_action_and_disconnect_race_launches_one_round(tmp_path):
    """The completing action and a dropping player cannot both start the round."""

    async def run():
        engine, sender, resolver = await build_game(tmp_path)
        await engine.process_payload("host", id_payload(engine, "host", "Open", "c-host"))
        assert engine.active_player_id == "player0"

        # Race the last action against that same player's socket dropping.
        submission = asyncio.create_task(
            engine.process_payload("player0", id_payload(engine, "player0", "Watch", "c-player"))
        )
        disconnect = asyncio.create_task(engine.handle_disconnect("player0"))
        await asyncio.wait_for(asyncio.gather(submission, disconnect), 2)
        await engine.wait_for_inference()

        assert engine.round_counter == 1
        assert resolver.rounds == 1
        assert engine.state is GameState.ACTIVE_TURN
        assert len(engine.turn_queue) == len(engine.players)
        assert len(set(engine.turn_queue)) == len(engine.turn_queue)
        assert len(sender.events_of_type("state_update")) == 2  # opening + round 1
        update = sender.events_of_type("state_update")[-1].payload
        assert update["round_number"] == 1
        # Whichever path won, the round contains the host action exactly once and
        # the player never holds two slots (either its action or one idle).
        assert update["submitted_actions"]["Host"] == "Open"
        assert len(update["player_resolutions"]) == 2
        await engine.shutdown()

    asyncio.run(run())
