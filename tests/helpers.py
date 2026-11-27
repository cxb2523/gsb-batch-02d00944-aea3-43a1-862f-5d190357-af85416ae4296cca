"""Test doubles for the Qt multimedia backend and the duration thread pool."""

import threading

from PyQt6.QtCore import QObject, pyqtSignal


class FakeMediaPlayer(QObject):
    """Subset of ``QMediaPlayer`` used by :class:`MusicPlayerWidget`."""

    positionChanged = pyqtSignal(int)
    durationChanged = pyqtSignal(int)
    mediaStatusChanged = pyqtSignal(object)

    def __init__(self, parent=None):
        super().__init__(parent)
        self._audio_output = None
        self._source = None
        self._position = 0
        self._playback_state = 0  # StoppedState
        self._media_status = 1  # NoMedia
        self.calls = []

    # -- configuration / inspection -----------------------------------
    def setAudioOutput(self, output):
        self._audio_output = output

    def audioOutput(self):
        return self._audio_output

    def setSource(self, url):
        self._source = url
        self.calls.append(("setSource", url.toString() if hasattr(url, "toString") else str(url)))
        self._position = 0
        # Mirrors QMediaPlayer: a new source starts out as LoadingMedia.
        self.setMediaStatus(1)

    def source(self):
        return self._source

    def play(self):
        self.calls.append(("play", self._playback_state))
        self._playback_state = 1  # PlayingState
        # Mimic a backend that has loaded the (new) source before playback
        # starts; this also ends the widget's "awaiting new media" phase.
        if self._media_status != 6:  # not EndOfMedia
            self.setMediaStatus(2)  # LoadedMedia

    def pause(self):
        self.calls.append(("pause", self._playback_state))
        self._playback_state = 2  # PausedState

    def stop(self):
        self.calls.append(("stop", None))
        self._playback_state = 0  # StoppedState

    def setPosition(self, position):
        self._position = int(position)

    def position(self):
        return self._position

    def playbackState(self):
        return self._playback_state

    def mediaStatus(self):
        return self._media_status

    def setPlaybackState(self, state):
        self._playback_state = int(state)

    # -- driving the widget -------------------------------------------
    def setMediaStatus(self, status):
        self._media_status = status
        if status == 6:  # EndOfMedia: real backends stop on their own
            self._playback_state = 0
        self.mediaStatusChanged.emit(status)

    def emitPosition(self, position):
        self._position = int(position)
        self.positionChanged.emit(int(position))

    def emitDuration(self, duration):
        self.durationChanged.emit(int(duration))

    def count_calls(self, name):
        return sum(1 for call in self.calls if call[0] == name)


class FakeAudioOutput(QObject):
    def __init__(self, parent=None):
        super().__init__(parent)
        self.volumes = []

    def setVolume(self, volume):
        self.volumes.append(volume)

    @property
    def last_volume(self):
        return self.volumes[-1] if self.volumes else None


class ImmediateThreadPool:
    """Run tasks synchronously on ``start`` so tests stay deterministic."""

    def __init__(self):
        self.started = []

    def start(self, task):
        self.started.append(task)
        task.run()


class QueuedThreadPool:
    """Collect tasks without running them, letting tests resolve them later."""

    def __init__(self):
        self.tasks = []

    def start(self, task):
        self.tasks.append(task)

    def run_all(self):
        for task in list(self.tasks):
            task.run()

    def clear(self):
        self.tasks.clear()


def make_duration_reader(mapping, calls=None, events=None):
    """Return a reader whose durations come from *mapping* (filename -> s)."""

    def _reader(filename, cancel_event):
        if calls is not None:
            calls.append(str(filename))
        event = None
        if events is not None:
            event = threading.Event()
            events[str(filename)] = event
        if event is not None:
            event.wait(5)
        return mapping[str(filename)]

    return _reader


def make_failing_reader(error=RuntimeError("boom"), calls=None):
    def _reader(filename, cancel_event):
        if calls is not None:
            calls.append(str(filename))
        raise error

    return _reader
