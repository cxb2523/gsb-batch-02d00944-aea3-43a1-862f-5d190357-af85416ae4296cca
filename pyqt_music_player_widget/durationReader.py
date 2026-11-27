"""Cancellable, non-blocking media duration reading.

``audioread`` is a synchronous (and potentially slow) library: opening a file
can take a noticeable amount of time, especially for compressed formats.  The
widget therefore never calls it on the GUI thread.  A :class:`DurationReadTask`
runs in a thread pool, reports its result through a queued Qt signal, and can
be discarded by the owner by setting the shared :class:`threading.Event`
before the result is emitted.

The result signal carries the *token* (generation) of the media it belongs to
so the receiver can ignore results of a previous track even when the task
finished after the track changed.
"""

import threading
from typing import Callable, Optional

import audioread

from PyQt6.QtCore import QObject, QRunnable, pyqtSignal


def read_duration_seconds(filename) -> float:
    """Return the duration of *filename* in seconds using ``audioread``.

    Raises whatever ``audioread`` raises when the file cannot be opened or the
    duration is not available.  Callers are expected to handle that and fall
    back to ``00:00``.
    """

    audio = audioread.audio_open(str(filename))
    try:
        return float(audio.duration)
    finally:
        close = getattr(audio, 'close', None)
        if callable(close):
            try:
                close()
            except Exception:  # pragma: no cover - defensive, backend specific
                pass


# A reader receives (filename, cancel_event) and returns duration in seconds.
DurationReader = Callable[[str, threading.Event], float]


class DurationReadSignals(QObject):
    """Signals emitted by :class:`DurationReadTask` from the worker thread."""

    # token, duration in milliseconds, success flag
    finished = pyqtSignal(int, int, bool)


class DurationReadTask(QRunnable):
    """Read the duration of *filename* in a worker thread.

    The task checks *cancel_event* before and after the (blocking) read.  When
    the event is set no signal is emitted at all, which means a cancelled read
    can never overwrite the state of the newly selected media.
    """

    def __init__(
        self,
        token: int,
        filename,
        reader: DurationReader,
        cancel_event: threading.Event,
        signals: Optional[DurationReadSignals] = None,
    ):
        super().__init__()
        self.__token = int(token)
        self.__filename = str(filename)
        self.__reader = reader
        self.__cancel_event = cancel_event
        self.signals = signals if signals is not None else DurationReadSignals()
        # The owner (the widget) keeps a Python reference until ``run`` has
        # returned, so the pool must not delete the object underneath it.  This
        # also keeps ``is_finished`` queryable after completion.
        self.setAutoDelete(False)
        # Set as soon as ``run`` returns (also on cancellation/failure) so the
        # owner can release its Python reference safely.
        self._done = threading.Event()

    @property
    def token(self) -> int:
        return self.__token

    @property
    def is_finished(self) -> bool:
        return self._done.is_set()

    def _emit(self, milliseconds: int, success: bool) -> None:
        try:
            self.signals.finished.emit(self.__token, int(milliseconds), bool(success))
        except RuntimeError:  # pragma: no cover - receiver/widget already gone
            pass

    def run(self) -> None:  # noqa: D401 - QRunnable API
        try:
            self._run()
        finally:
            self._done.set()

    def _run(self) -> None:
        if self.__cancel_event.is_set():
            return

        try:
            seconds = self.__reader(self.__filename, self.__cancel_event)
        except Exception:
            if not self.__cancel_event.is_set():
                self._emit(0, False)
            return

        if self.__cancel_event.is_set():
            return

        try:
            milliseconds = max(0, int(round(float(seconds) * 1000)))
        except (TypeError, ValueError):
            milliseconds = 0

        if self.__cancel_event.is_set():
            return

        self._emit(milliseconds, True)
