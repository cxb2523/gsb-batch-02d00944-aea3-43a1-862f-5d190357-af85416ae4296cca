"""Behavioural tests for :class:`MusicPlayerWidget`.

All tests run head-less (offscreen Qt platform), use a fake multimedia backend
and locally generated WAV files / fake duration readers.  Nothing touches real
audio hardware or the network.
"""

import pytest

from pyqt_music_player_widget import MusicPlayerWidget
from pyqt_music_player_widget.durationReader import DurationReadTask, read_duration_seconds

from .helpers import (
    FakeAudioOutput,
    FakeMediaPlayer,
    ImmediateThreadPool,
    QueuedThreadPool,
    make_duration_reader,
    make_failing_reader,
)


# ----------------------------------------------------------------------
# fixtures
# ----------------------------------------------------------------------
@pytest.fixture
def recorder():
    class Recorder:
        def __init__(self):
            self.played = []
            self.positions = []
            self.durations = []

    return Recorder()


@pytest.fixture
def build(qapp):
    created = []

    def _build(volume=True, durations=None, thread_pool=None, reader=None, title=False):
        player = FakeMediaPlayer()
        audio = FakeAudioOutput()
        if reader is None:
            durations = durations if durations is not None else {}
            reader = make_duration_reader(durations)
        pool = thread_pool if thread_pool is not None else ImmediateThreadPool()
        widget = MusicPlayerWidget(
            volume=volume,
            title=title,
            media_player=player,
            audio_output=audio,
            duration_reader=reader,
            thread_pool=pool,
        )
        created.append(widget)
        return widget, player, audio, pool

    yield _build
    for widget in created:
        widget.close()


@pytest.fixture
def connect_signals(recorder):
    def _connect(widget):
        widget.played.connect(lambda value: recorder.played.append(value))
        widget.positionUpdated.connect(lambda value: recorder.positions.append(value))
        widget.durationUpdated.connect(lambda value: recorder.durations.append(value))

    return _connect


def label_text(widget, attr):
    return getattr(widget, attr).text()


# ----------------------------------------------------------------------
# normal track switching
# ----------------------------------------------------------------------
def test_setMedia_resets_ui_and_reports_new_duration(build, connect_signals, recorder):
    widget, player, audio, pool = build(
        durations={"C:/a.mp3": 120.0, "C:/b.mp3": 45.0}
    )
    connect_signals(widget)

    widget.setMedia("C:/a.mp3")
    widget.play()
    assert widget.getCurrentMediaLength() == 120_000
    assert label_text(widget, "_MusicPlayerWidget__curLenLbl") == "02:00"

    widget.play()  # no-op, already playing
    assert recorder.played == [True]

    widget.setMedia("C:/b.mp3")

    # New track: slider, labels, buttons are all reset ...
    assert widget.getCurrentMediaLength() == 45_000
    assert label_text(widget, "_MusicPlayerWidget__curLenLbl") == "00:45"
    assert label_text(widget, "_MusicPlayerWidget__timerLbl") == "00:00"
    assert recorder.durations[-1] == 45_000
    assert widget.isPlaying() is False
    # ... and only the *new* duration was ever reported for this track.
    assert recorder.durations == [120_000, 45_000]
    # Switching tracks is not a stop: no spurious played(False).
    assert recorder.played == [True]


def test_setMedia_without_play_does_not_emit_played_false(build):
    widget, player, audio, pool = build(durations={"C:/a.mp3": 10.0})
    seen = []
    widget.played.connect(seen.append)

    widget.setMedia("C:/a.mp3")
    widget.setMedia("C:/b.mp3")
    assert seen == []


def test_duration_read_failure_falls_back_to_zero_without_crash(build, connect_signals, recorder):
    widget, player, audio, pool = build(reader=make_failing_reader())

    connect_signals(widget)
    widget.setMedia("C:/missing.mp3")

    assert recorder.durations == [0]
    assert label_text(widget, "_MusicPlayerWidget__curLenLbl") == "00:00"
    assert widget.getCurrentMediaLength() == 0
    # No duration -> progress slider disabled, play button still usable.
    slider = getattr(widget, "_MusicPlayerWidget__slider")
    assert slider.isEnabled() is False


def test_duration_slider_enabled_state_tracks_new_duration(build):
    widget, player, audio, pool = build(reader=make_failing_reader())
    slider = getattr(widget, "_MusicPlayerWidget__slider")
    widget.setMedia("C:/missing.mp3")
    assert slider.isEnabled() is False

    ok_widget, _, _, _ = build(durations={"C:/good.mp3": 30.0})
    ok_slider = getattr(ok_widget, "_MusicPlayerWidget__slider")
    ok_widget.setMedia("C:/good.mp3")
    assert ok_slider.isEnabled() is True
    assert ok_slider.maximum() == 30_000


# ----------------------------------------------------------------------
# fast consecutive switching: stale results must be dropped
# ----------------------------------------------------------------------
def test_rapid_setMedia_discards_stale_duration_and_position(build, connect_signals, recorder):
    pool = QueuedThreadPool()
    widget, player, audio, pool = build(
        durations={"C:/old.mp3": 300.0, "C:/new.mp3": 20.0}, thread_pool=pool
    )
    connect_signals(widget)

    widget.setMedia("C:/old.mp3")
    old_task = pool.tasks[-1]
    widget.play()
    player.emitPosition(150_000)

    # Switch immediately, before the old read finished.
    widget.setMedia("C:/new.mp3")
    new_task = pool.tasks[-1]
    assert old_task is not new_task

    # The old read completes *after* the switch: must be ignored.
    old_task.run()
    assert widget.getCurrentMediaLength() == 0
    assert recorder.durations == []

    # The new read then wins.
    new_task.run()
    assert widget.getCurrentMediaLength() == 20_000
    assert recorder.durations == [20_000]
    assert label_text(widget, "_MusicPlayerWidget__curLenLbl") == "00:20"


def test_rapid_setMedia_ignores_queued_position_updates(build, connect_signals, recorder):
    pool = QueuedThreadPool()
    widget, player, audio, pool = build(
        durations={"C:/old.mp3": 300.0, "C:/new.mp3": 100.0}, thread_pool=pool
    )
    connect_signals(widget)
    player.setPlaybackState(1)

    widget.setMedia("C:/old.mp3")
    pool.tasks[-1].run()
    widget.play()
    player.emitPosition(200_000)
    assert recorder.positions[-1] == 200_000

    widget.setMedia("C:/new.mp3")
    pool.tasks[-1].run()
    recorder.positions.clear()

    # A late position event from the previous track arrives after the switch.
    player.emitPosition(210_000)

    assert recorder.positions == []
    assert label_text(widget, "_MusicPlayerWidget__timerLbl") == "00:00"
    slider = getattr(widget, "_MusicPlayerWidget__slider")
    assert slider.value() == 0


def test_rapid_setMedia_three_tracks_only_last_wins(build, connect_signals, recorder):
    pool = QueuedThreadPool()
    widget, player, audio, pool = build(
        durations={"C:/a.mp3": 10.0, "C:/b.mp3": 20.0, "C:/c.mp3": 30.0},
        thread_pool=pool,
    )
    connect_signals(widget)

    widget.setMedia("C:/a.mp3")
    widget.setMedia("C:/b.mp3")
    widget.setMedia("C:/c.mp3")
    tasks = list(pool.tasks)

    # Resolve out of order: c, a, b.
    tasks[2].run()
    tasks[0].run()
    tasks[1].run()

    assert widget.getCurrentMediaLength() == 30_000
    assert recorder.durations == [30_000]


def test_slow_old_read_is_cancelled_and_never_applied(qapp):
    """With real worker threads, a slow read for the old track is discarded."""
    import threading
    import time

    from PyQt6.QtCore import QThreadPool

    from pyqt_music_player_widget import MusicPlayerWidget

    old_started = threading.Event()
    release_old = threading.Event()
    new_done = threading.Event()

    def reader(filename, cancel_event):
        if filename.endswith("old.mp3"):
            old_started.set()
            # Simulate a slow read that finishes *after* the track change.
            release_old.wait(5)
            return 300.0
        new_done.set()
        return 20.0

    widget = MusicPlayerWidget(
        volume=False,
        media_player=FakeMediaPlayer(),
        audio_output=FakeAudioOutput(),
        duration_reader=reader,
        thread_pool=QThreadPool.globalInstance(),
    )
    durations = []
    widget.durationUpdated.connect(durations.append)

    widget.setMedia("C:/old.mp3")
    assert old_started.wait(5)
    widget.setMedia("C:/new.mp3")

    # The new read finishes first and wins.
    deadline = time.monotonic() + 5
    while not new_done.is_set() and time.monotonic() < deadline:
        qapp.processEvents()
        time.sleep(0.01)

    # Now let the old (cancelled) read finish; it must be dropped.
    release_old.set()
    time.sleep(0.1)
    for _ in range(20):
        qapp.processEvents()
        time.sleep(0.01)

    widget.close()
    assert widget.getCurrentMediaLength() == 20_000
    assert durations == [20_000]


def test_disabled_controls_stay_disabled_when_duration_arrives(build):
    widget, player, audio, pool = build(durations={"C:/a.mp3": 30.0})
    slider = getattr(widget, "_MusicPlayerWidget__slider")
    play_btn = getattr(widget, "_MusicPlayerWidget__playBtn")

    widget.setEnabledWithoutMute(False)
    widget.setMedia("C:/a.mp3")

    assert slider.isEnabled() is False
    assert play_btn.isEnabled() is False

    widget.setEnabledWithoutMute(True)
    assert slider.isEnabled() is True
    assert play_btn.isEnabled() is True


# ----------------------------------------------------------------------
# dragging the progress slider
# ----------------------------------------------------------------------
def test_drag_while_playing_resumes_after_release(build, connect_signals, recorder):
    widget, player, audio, pool = build(durations={"C:/a.mp3": 100.0})
    connect_signals(widget)
    widget.setMedia("C:/a.mp3")
    widget.play()
    player.emitPosition(5_000)
    player.calls.clear()

    slider = getattr(widget, "_MusicPlayerWidget__slider")
    slider.pressed.emit(40_000)
    assert player.count_calls("pause") == 1
    slider.dragged.emit(42_000)
    assert label_text(widget, "_MusicPlayerWidget__timerLbl") == "00:42"

    # While dragging, player position updates must not override the preview.
    player.emitPosition(1_000)
    assert label_text(widget, "_MusicPlayerWidget__timerLbl") == "00:42"

    slider.released.emit(42_000)
    assert player.count_calls("play") == 1
    assert widget.isPlaying() is True
    assert label_text(widget, "_MusicPlayerWidget__timerLbl") == "00:42"
    assert player.position() == 42_000


def test_drag_while_paused_stays_paused_even_if_button_name_is_pause(build):
    """The old implementation guessed state from the button object name."""
    widget, player, audio, pool = build(durations={"C:/a.mp3": 100.0})
    widget.setMedia("C:/a.mp3")
    widget.play()
    widget.pause()
    player.calls.clear()

    slider = getattr(widget, "_MusicPlayerWidget__slider")
    # Simulate an inconsistent/leftover icon while actually paused.
    slider.pressed.emit(10_000)
    slider.dragged.emit(20_000)
    slider.released.emit(20_000)

    assert player.count_calls("play") == 0
    assert widget.isPlaying() is False
    assert player.position() == 20_000


def test_drag_restore_ignores_object_name(build):
    widget, player, audio, pool = build(durations={"C:/a.mp3": 100.0})
    play_btn = getattr(widget, "_MusicPlayerWidget__playBtn")
    slider = getattr(widget, "_MusicPlayerWidget__slider")
    widget.setMedia("C:/a.mp3")
    widget.play()
    play_btn.setObjectName("play")  # pretend the icon got out of sync
    player.calls.clear()

    slider.pressed.emit(1_000)
    slider.dragged.emit(30_000)
    slider.released.emit(30_000)

    # Real state was "playing", so playback resumes regardless of the name.
    assert player.count_calls("play") == 1
    assert widget.isPlaying() is True


def test_drag_position_clamped_to_duration(build):
    widget, player, audio, pool = build(durations={"C:/a.mp3": 10.0})
    widget.setMedia("C:/a.mp3")
    widget.play()
    slider = getattr(widget, "_MusicPlayerWidget__slider")
    slider.pressed.emit(5_000)
    slider.dragged.emit(999_000)
    slider.released.emit(999_000)
    assert player.position() == 10_000


# ----------------------------------------------------------------------
# natural end vs manual stop
# ----------------------------------------------------------------------
def test_natural_end_resets_and_emits_played_false_once(build, connect_signals, recorder):
    widget, player, audio, pool = build(durations={"C:/a.mp3": 10.0})
    connect_signals(widget)
    widget.setMedia("C:/a.mp3")
    widget.play()
    player.calls.clear()

    player.setMediaStatus(6)  # EndOfMedia
    assert recorder.played == [True, False]
    assert widget.isPlaying() is False
    assert label_text(widget, "_MusicPlayerWidget__timerLbl") == "00:00"
    assert player.position() == 0
    # Natural end must not call stop() a second time.
    assert player.count_calls("stop") == 0

    # A duplicate EndOfMedia notification is a no-op.
    player.setMediaStatus(6)
    assert recorder.played == [True, False]


def test_manual_stop_resets_and_is_idempotent(build, connect_signals, recorder):
    widget, player, audio, pool = build(durations={"C:/a.mp3": 10.0})
    connect_signals(widget)
    widget.setMedia("C:/a.mp3")
    widget.play()
    player.emitPosition(3_000)
    player.calls.clear()

    widget.stop()
    assert recorder.played == [True, False]
    assert player.count_calls("stop") == 1
    assert widget.isPlaying() is False
    assert label_text(widget, "_MusicPlayerWidget__timerLbl") == "00:00"
    assert player.position() == 0

    widget.stop()
    widget.stop()
    assert recorder.played == [True, False]
    assert player.count_calls("stop") == 1


def test_stop_after_natural_end_does_not_emit_twice(build, connect_signals, recorder):
    widget, player, audio, pool = build(durations={"C:/a.mp3": 10.0})
    connect_signals(widget)
    widget.setMedia("C:/a.mp3")
    widget.play()

    player.setMediaStatus(6)  # natural end
    player.calls.clear()
    widget.stop()
    assert recorder.played == [True, False]
    assert player.count_calls("stop") == 0


def test_queued_end_of_media_from_old_track_is_ignored(build, connect_signals, recorder):
    widget, player, audio, pool = build(durations={"C:/a.mp3": 10.0, "C:/b.mp3": 20.0})
    connect_signals(widget)
    widget.setMedia("C:/a.mp3")
    widget.play()

    # Switch tracks; before the new source reports itself as loading, a stale
    # EndOfMedia notification for the old track arrives.
    widget.setMedia("C:/b.mp3")
    player.setMediaStatus(6)

    assert recorder.played == [True]
    assert widget.isPlaying() is False
    assert label_text(widget, "_MusicPlayerWidget__timerLbl") == "00:00"

    # Once the new media is loaded and played, a real end is honoured.
    player.setMediaStatus(2)  # LoadedMedia
    widget.play()
    player.setMediaStatus(6)
    assert recorder.played == [True, True, False]


def test_position_at_end_is_treated_as_finish(build, connect_signals, recorder):
    widget, player, audio, pool = build(durations={"C:/a.mp3": 10.0})
    connect_signals(widget)
    widget.setMedia("C:/a.mp3")
    widget.play()

    # The Windows backend may simply stop advancing at ``duration`` instead of
    # emitting EndOfMedia.
    player.emitPosition(10_000)

    assert recorder.played == [True, False]
    assert widget.isPlaying() is False
    assert player.position() == 0


def test_play_after_stop_works_again(build, connect_signals, recorder):
    widget, player, audio, pool = build(durations={"C:/a.mp3": 10.0})
    connect_signals(widget)
    widget.setMedia("C:/a.mp3")
    widget.play()
    widget.stop()
    widget.play()
    assert recorder.played == [True, False, True]
    assert widget.isPlaying() is True


def test_stop_without_media_is_a_silent_noop(build, connect_signals, recorder):
    widget, player, audio, pool = build(durations={})
    widget.stop()
    widget.stop()
    assert recorder.played == []
    assert player.count_calls("stop") == 0


# ----------------------------------------------------------------------
# volume / mute persistence and title
# ----------------------------------------------------------------------
def test_volume_and_mute_survive_track_change(build):
    widget, player, audio, pool = build(durations={"C:/a.mp3": 10.0, "C:/b.mp3": 20.0})
    widget.setVolume(37)
    assert widget.getVolume() == 37
    assert audio.last_volume == pytest.approx(0.37)

    mute_btn = getattr(widget, "_MusicPlayerWidget__muteBtn")
    mute_btn.click()
    assert widget.isMuted() is True
    assert audio.last_volume == 0
    assert widget.getMute() is False  # volume slider disabled while muted

    widget.setMedia("C:/b.mp3")

    assert widget.getVolume() == 37
    assert widget.isMuted() is True
    assert audio.last_volume == 0
    assert widget.getMute() is False

    mute_btn.click()  # unmute
    assert widget.isMuted() is False
    assert audio.last_volume == pytest.approx(0.37)
    assert widget.getMute() is True


def test_title_label_set_per_track(build):
    widget, player, audio, pool = build(durations={"C:/music/song.mp3": 1.0}, title=True)
    title_label = getattr(widget, "_MusicPlayerWidget__title_label")
    widget.setMedia("C:/music/song.mp3")
    assert title_label.text() == "song.mp3"
    widget.setMedia("C:/music/other.mp3", title="Custom")
    assert title_label.text() == "Custom"


# ----------------------------------------------------------------------
# duration task unit tests
# ----------------------------------------------------------------------
def test_duration_task_emits_once_and_reports_success(qapp):
    task = DurationReadTask(7, "x", lambda name, ev: 12.5, __import__("threading").Event())
    results = []
    task.signals.finished.connect(lambda *args: results.append(args))
    task.run()
    assert results == [(7, 12_500, True)]


def test_duration_task_cancelled_does_not_emit(qapp):
    import threading

    event = threading.Event()
    event.set()
    task = DurationReadTask(1, "x", lambda name, ev: 12.5, event)
    results = []
    task.signals.finished.connect(lambda *args: results.append(args))
    task.run()
    assert results == []


def test_duration_task_failure_reports_failure(qapp):
    import threading

    def boom(name, ev):
        raise OSError("cannot read")

    task = DurationReadTask(2, "x", boom, threading.Event())
    results = []
    task.signals.finished.connect(lambda *args: results.append(args))
    task.run()
    assert results == [(2, 0, False)]


# ----------------------------------------------------------------------
# end-to-end with locally generated audio + real thread pool
# ----------------------------------------------------------------------
def test_real_audio_file_duration_read(qapp, make_wav):
    path = make_wav("two_seconds.wav", seconds=2.0)
    widget = MusicPlayerWidget(
        volume=False,
        media_player=FakeMediaPlayer(),
        audio_output=FakeAudioOutput(),
    )
    durations = []
    widget.durationUpdated.connect(durations.append)
    widget.setMedia(str(path))

    # Wait for the queued result from the real QThreadPool.
    import time

    deadline = time.monotonic() + 10
    while not durations and time.monotonic() < deadline:
        qapp.processEvents()
        time.sleep(0.01)

    widget.close()
    assert durations, "duration read never completed"
    assert durations[-1] == pytest.approx(2_000, abs=50)


def test_read_duration_seconds_returns_float(make_wav):
    path = make_wav("half.wav", seconds=0.5)
    assert read_duration_seconds(path) == pytest.approx(0.5, abs=0.05)
