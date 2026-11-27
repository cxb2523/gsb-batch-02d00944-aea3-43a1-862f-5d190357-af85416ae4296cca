"""A small PyQt6 music player widget.

The widget keeps a single source of truth for the *currently selected media*:
every signal handler, slider reset and asynchronous duration read is gated by a
monotonically increasing media token.  Results belonging to a previous track
can therefore never overwrite the state of the new one, no matter in which
order the events arrive.

Playback state (playing / paused / stopped / finished / seeking) is tracked
explicitly instead of being inferred from button icons or object names, so the
slider, timer labels, buttons and signals always converge to a consistent
result.
"""

import pathlib
import threading

import audioread  # module-level reference kept so tests can patch it

from PyQt6.QtCore import QThreadPool, QUrl, Qt, pyqtSignal
from PyQt6.QtMultimedia import QAudioOutput, QMediaPlayer
from PyQt6.QtWidgets import QHBoxLayout, QLabel, QVBoxLayout, QWidget

from .compatWidgets import DefaultMediaSlider, DefaultSvgButton
from .durationReader import DurationReadSignals, DurationReadTask, read_duration_seconds


def _enum_value(value):
    """Return the integer value of a Qt enum, tolerating plain ints."""

    return int(getattr(value, 'value', value))


class MusicPlayerWidget(QWidget):
    played = pyqtSignal(bool)
    positionUpdated = pyqtSignal(int)
    durationUpdated = pyqtSignal(int)

    _STATUS_END = _enum_value(QMediaPlayer.MediaStatus.EndOfMedia)
    _STATUS_LOADING = _enum_value(QMediaPlayer.MediaStatus.LoadingMedia)
    _STATUS_NO_MEDIA = _enum_value(QMediaPlayer.MediaStatus.NoMedia)
    _STATE_STOPPED = _enum_value(QMediaPlayer.PlaybackState.StoppedState)
    _STATE_PLAYING = _enum_value(QMediaPlayer.PlaybackState.PlayingState)
    _STATUS_READY = frozenset(
        _enum_value(status)
        for status in (
            QMediaPlayer.MediaStatus.LoadedMedia,
            QMediaPlayer.MediaStatus.BufferedMedia,
            QMediaPlayer.MediaStatus.BufferingMedia,
            QMediaPlayer.MediaStatus.StalledMedia,
        )
    )

    def __init__(self, title=False, title_file_ext=True, slider=None, control_alignment=Qt.AlignmentFlag.AlignCenter, volume=True,
                 style=None, spacing=(5, 5, 10, 30), media_player=None, audio_output=None,
                 duration_reader=None, thread_pool=None):
        super().__init__()
        self.__title_file_ext = title_file_ext
        self.__media_player = media_player
        self.__audio_output = audio_output
        self.__duration_reader = duration_reader
        self.__thread_pool = thread_pool
        self.__initUi(control_alignment, title, spacing, slider=slider, volume=volume, style=style)

    # ------------------------------------------------------------------
    # construction
    # ------------------------------------------------------------------
    def __initUi(self, control_alignment, title, spacing, slider=None, volume=False, volume_width=100, style=None):
        self.__mediaPlayer = QMediaPlayer() if self.__media_player is None else self.__media_player
        self.__audioOutput = QAudioOutput() if self.__audio_output is None else self.__audio_output
        self.__mediaPlayer.setAudioOutput(self.__audioOutput)

        # Duration reading is asynchronous and cancellable.  ``__mediaToken``
        # identifies the current track; results with another token are stale.
        self.__mediaToken = 0
        self.__durationCancel = None
        self.__durationResolved = False
        self.__durationAuthoritative = False
        self.__durationMs = 0
        # Keeps the per-read signal objects alive until their result has been
        # delivered (the worker task itself is pool-managed).
        self.__durationSignals = {}
        # PyQt does not keep a Python reference to a QRunnable handed to
        # QThreadPool.start(); hold one here until the task reports back (or is
        # pruned after finishing) so a worker can never touch a collected
        # object.
        self.__durationTasks = {}
        # Duration as reported by the Qt backend (same clock as positions).
        # Used only for end-of-track detection; never shown in the UI.
        self.__backendDurationMs = 0
        self.__threadPool = self.__thread_pool or QThreadPool.globalInstance()
        if self.__duration_reader is None:
            self.__duration_reader = self.__duration_reader_default

        # Playback state -- the single source of truth.
        self.__hasMedia = False
        self.__controlsEnabled = True
        self.__isPlaying = False
        self.__stopHandled = False
        self.__positionCurrent = False
        self.__positionMs = 0
        self.__seeking = False
        self.__wasPlayingBeforeDrag = False
        # Set right after ``setSource``: any status event that arrives before
        # the new source reports itself as loading/loaded belongs to the old
        # track and must not finish the new one.
        self.__awaitingNewMedia = False

        self.__timerLbl = QLabel()
        self.__curLenLbl = QLabel()
        self.__slash = QLabel()

        self.__slider = slider if slider else DefaultMediaSlider()
        self.__slider.pressed.connect(self.__handlePressed)
        self.__slider.dragged.connect(self.__handleDragged)
        self.__slider.released.connect(self.__handleReleased)
        self.__slider.setRange(0, 0)
        self.__slider.setEnabled(False)

        self.__zeroTimeStr = '00:00'

        # Volume/mute state exists regardless of whether the volume controls
        # are shown, so callers can always query/persist it.
        self.__volume = 100
        self.__mute = False

        timer_layout = QHBoxLayout()
        self.__timerLbl.setText(self.__zeroTimeStr)
        self.__curLenLbl.setText(self.__zeroTimeStr)
        self.__slash.setText("/")
        timer_layout.addWidget(self.__timerLbl)
        timer_layout.addWidget(self.__slash)
        timer_layout.addWidget(self.__curLenLbl)

        timer_layout.setSpacing(spacing[0])

        lay = QHBoxLayout()
        lay.addWidget(self.__slider)
        lay.addLayout(timer_layout)

        if volume:
            mute_layout = QHBoxLayout()

            self.__volume_slider = DefaultMediaSlider()
            self.__volume_slider.setFixedWidth(volume_width)
            self.__volume_slider.setSliderPosition(self.__volume * 100)
            self.__volume_slider.released.connect(self.__volumeChanged)
            self.__volume_slider.dragged.connect(self.__volumeChanged)

            self.__muteBtn = DefaultSvgButton()
            self.__muteBtn.setIcon('ico/volume.svg')
            self.__muteBtn.setObjectName('mute')

            self.__muteBtn.clicked.connect(self.__toggleMute)
            self.__muteBtn.setFixedWidth(spacing[3])
            mute_layout.addWidget(self.__muteBtn)
            mute_layout.addWidget(self.__volume_slider)
            mute_layout.setSpacing(spacing[1])
            lay.addLayout(mute_layout)

        lay.setSpacing(spacing[2])
        lay.setContentsMargins(0, 0, 0, 0)

        topWidget = QWidget()
        topWidget.setLayout(lay)

        self.__playBtn = DefaultSvgButton()
        self.__playBtn.setIcon('ico/play.svg')
        self.__playBtn.setObjectName('play')
        self.__playBtn.setEnabled(False)

        self.__stopBtn = DefaultSvgButton()
        self.__stopBtn.setIcon('ico/stop.svg')
        self.__stopBtn.setEnabled(False)

        btns = [self.__playBtn, self.__stopBtn]

        self.__playBtn.clicked.connect(self.togglePlayback)
        self.__stopBtn.clicked.connect(self.stop)

        lay = QHBoxLayout()
        lay.setAlignment(control_alignment)
        for btn in btns:
            lay.addWidget(btn)

        self.__title_label = None
        if title:
            self.__title_label = QLabel()
            self.__title_label.setAlignment(control_alignment | Qt.AlignmentFlag.AlignCenter)
            lay.addWidget(self.__title_label)

        lay.setContentsMargins(0, 0, 0, 0)

        bottomWidget = QWidget()
        bottomWidget.setLayout(lay)

        lay = QVBoxLayout()
        lay.addWidget(topWidget)
        lay.addWidget(bottomWidget)
        lay.setContentsMargins(2, 2, 2, 2)

        self.setLayout(lay)

        self.__mediaPlayer.positionChanged.connect(self.__updatePosition)
        self.__mediaPlayer.durationChanged.connect(self.__updateDuration)
        self.__mediaPlayer.mediaStatusChanged.connect(self.__handleMediaStatusChanged)

        if volume:
            self.__applyVolume()

    # ------------------------------------------------------------------
    # duration (asynchronous, cancellable)
    # ------------------------------------------------------------------
    @staticmethod
    def __duration_reader_default(filename, cancel_event):
        # Deliberately uses the module-level ``audioread`` reference (instead
        # of ``durationReader.read_duration_seconds``) so callers that patch
        # ``musicPlayerWidget.audioread`` keep working.  Failures propagate and
        # are handled by the task, which reports ``00:00``.
        audio = audioread.audio_open(str(filename))
        try:
            return float(audio.duration)
        finally:
            close = getattr(audio, 'close', None)
            if callable(close):
                try:
                    close()
                except Exception:  # pragma: no cover - backend specific
                    pass

    def __cancelDurationRead(self):
        if self.__durationCancel is not None:
            self.__durationCancel.set()
        self.__durationCancel = None

    def __startDurationRead(self, filename):
        self.__cancelDurationRead()
        # Prune bookkeeping for reads that already completed.
        for token in [t for t, task in self.__durationTasks.items() if task.is_finished]:
            self.__durationTasks.pop(token, None)
            self.__durationSignals.pop(token, None)

        self.__durationResolved = False
        self.__durationAuthoritative = False
        self.__durationMs = 0

        cancel_event = threading.Event()
        self.__durationCancel = cancel_event
        token = self.__mediaToken

        signals = DurationReadSignals()
        # Connect directly to a bound method of this QObject: the result is
        # then delivered through a queued connection (worker -> GUI thread).
        signals.finished.connect(self.__handleDurationReadFinished)
        self.__durationSignals[token] = signals

        task = DurationReadTask(token, filename, self.__duration_reader, cancel_event, signals)
        self.__durationTasks[token] = task
        self.__threadPool.start(task)

    def __handleDurationReadFinished(self, token, duration_ms, success):
        self.__durationSignals.pop(token, None)
        self.__durationTasks.pop(token, None)

        # Ignore results that belong to a previously selected track.  This is
        # what makes fast consecutive ``setMedia`` calls safe.
        if token != self.__mediaToken:
            return
        if self.__durationAuthoritative:
            # An authoritative (positive) audioread result is already applied.
            return

        if not success:
            # A failed read falls back to ``00:00`` but must not clobber a
            # duration the Qt backend already provided.
            if self.__durationMs > 0:
                return
            self.__applyDuration(0)
            return

        # A successful audioread value is authoritative and overrides a
        # fallback duration that ``durationChanged`` may have reported first.
        self.__durationAuthoritative = int(duration_ms) > 0
        self.__applyDuration(int(duration_ms))

    def __applyDuration(self, duration_ms):
        duration_ms = max(0, int(duration_ms))
        if self.__durationResolved and duration_ms == self.__durationMs:
            # Same value already applied: keep the signal edge-consistent by
            # not emitting ``durationUpdated`` twice for one value.
            return

        self.__durationMs = duration_ms
        self.__durationResolved = True
        self.__slider.setPageStep(max(1, duration_ms // 1000))

        if self.__positionMs > duration_ms:
            self.__positionMs = duration_ms
        self.__slider.setRange(0, duration_ms)
        if not self.__seeking:
            # Do not move the handle while the user is dragging it.
            self.__slider.setValue(self.__positionMs)
        self.__curLenLbl.setText(self.__formatTime(duration_ms))
        self.__slider.setEnabled(duration_ms > 0 and self.__controlsEnabled)
        self.durationUpdated.emit(duration_ms)

    def __updateDuration(self, duration_ms):
        """Duration reported by the Qt backend.

        This value shares the backend's clock, so it is also used for
        end-of-track detection.  As a *display* value it is only a fallback:
        a successful ``audioread`` result always wins because it was read for
        exactly the currently selected file.
        """
        try:
            duration_ms = int(duration_ms)
        except (TypeError, ValueError):
            return
        if duration_ms <= 0:
            return
        if self.__awaitingNewMedia:
            # Queued from the previous source: the new one has not reported
            # itself as loading/loaded yet.
            return
        self.__backendDurationMs = duration_ms
        if self.__durationAuthoritative:
            return
        self.__applyDuration(duration_ms)

    # ------------------------------------------------------------------
    # public helpers
    # ------------------------------------------------------------------
    def __getMediaLengthHumanFriendly(self, filename):
        """Synchronous helper kept for backwards compatibility.

        ``setMedia`` deliberately does *not* call this; it uses the async
        duration path instead.
        """
        try:
            media_length = read_duration_seconds(filename)
        except Exception:
            return self.__zeroTimeStr
        return self.__formatTime(int(media_length * 1000))

    def setEnabledWithoutMute(self, value):
        self.__controlsEnabled = bool(value)
        self.__playBtn.setEnabled(value)
        self.__stopBtn.setEnabled(value)
        self.__slider.setEnabled(bool(value) and self.__durationMs > 0)

    def getVolume(self):
        return self.__volume

    def getMute(self):
        slider = getattr(self, '_MusicPlayerWidget__volume_slider', None)
        if slider is None:
            return not self.__mute
        return slider.isEnabled()

    def isMuted(self):
        return self.__mute

    def isPlaying(self):
        return self.__isPlaying

    def __applyVolume(self):
        self.__audioOutput.setVolume(0 if self.__mute else self.__volume / 100)

    def setVolume(self, value):
        assert 0 <= value <= 100
        self.__volume = int(value)
        self.__applyVolume()
        slider = getattr(self, '_MusicPlayerWidget__volume_slider', None)
        if slider is not None and not self.__mute:
            slider.setSliderPosition(self.__volume * 100)

    def __volumeChanged(self, pos):
        self.__volume = max(0, min(100, int(pos) // 100))
        self.__audioOutput.setVolume(self.__volume / 100)

    # ------------------------------------------------------------------
    # progress slider dragging
    # ------------------------------------------------------------------
    def __handlePressed(self, pos):
        # Without media or a known duration there is nothing meaningful to
        # seek; the slider is disabled in that state anyway.
        if not self.__hasMedia or self.__durationMs <= 0:
            return
        # Remember the real playback state before the temporary pause.  The
        # button icon / object name is deliberately not consulted.
        self.__wasPlayingBeforeDrag = self.__isPlaying
        self.__seeking = True
        if self.__isPlaying:
            self.__mediaPlayer.pause()
        self.__setPosition(pos)

    def __handleDragged(self, pos):
        if not self.__seeking:
            return
        try:
            pos = int(pos)
        except (TypeError, ValueError):
            return
        pos = max(0, pos)
        if self.__durationMs > 0:
            pos = min(pos, self.__durationMs)
        self.__positionMs = pos
        self.__timerLbl.setText(self.__formatTime(pos))

    def __handleReleased(self, pos):
        if not self.__seeking:
            # A release without a matching press (e.g. after ``stop()`` reset
            # the state mid-drag) must not move a stopped player.
            return
        self.__seeking = False
        self.__setPosition(pos)
        self.__positionCurrent = True
        self.__slider.setValue(self.__positionMs)
        self.__timerLbl.setText(self.__formatTime(self.__positionMs))
        self.positionUpdated.emit(self.__positionMs)

        # Restore using the remembered state, never by inspecting the button
        # object name or icon.
        if self.__wasPlayingBeforeDrag:
            self.__isPlaying = True
            self.__stopHandled = False
            self.__setPlayButtonState(True)
            self.__stopBtn.setEnabled(self.__controlsEnabled)
            self.__mediaPlayer.play()
        else:
            self.__isPlaying = False
            self.__setPlayButtonState(False)
            # The state to restore is "paused".  If playback was started by
            # another path while the drag was in progress, stop it so the
            # backend and the widget agree.
            if (_enum_value(self.__mediaPlayer.playbackState()) == self._STATE_PLAYING
                    and not self.__stopHandled):
                self.__mediaPlayer.pause()
        self.__wasPlayingBeforeDrag = False

    def __setPosition(self, pos):
        try:
            pos = int(pos)
        except (TypeError, ValueError):
            return
        pos = max(0, pos)
        if self.__durationMs > 0:
            pos = min(pos, self.__durationMs)
        self.__positionMs = pos
        self.__mediaPlayer.setPosition(pos)

    # ------------------------------------------------------------------
    # formatting / media player callbacks
    # ------------------------------------------------------------------
    def __formatTime(self, millis):
        millis = max(0, int(millis))
        seconds = int((millis / 1000) % 60)
        minutes = int((millis / (1000 * 60)) % 60)
        return "%02d:%02d" % (minutes, seconds)

    def __updatePosition(self, pos):
        try:
            pos = max(0, int(pos))
        except (TypeError, ValueError):
            return

        if self.__seeking:
            # While dragging, the label is driven by the drag handlers.  The
            # player must not fight with the user's preview.
            return
        if self.__awaitingNewMedia:
            # A position emitted by the old track before the new source
            # reported itself as loading/loaded still carries the old value.
            return
        if not self.__positionCurrent:
            # Ignore queued position updates from the previous track.  The
            # flag is enabled once the new media is loaded/played.
            return

        # Positions share the backend's clock, so clamp them to the backend
        # duration when known (the displayed ``audioread`` duration may differ
        # slightly for some containers).
        end_duration = self.__backendDurationMs or self.__durationMs
        if self.__backendDurationMs > 0 and pos > self.__backendDurationMs:
            # Out-of-range value from a previous track: drop it entirely.
            return
        display_pos = pos
        if self.__durationMs > 0:
            display_pos = min(pos, self.__durationMs)

        self.__positionMs = display_pos
        self.__slider.setValue(display_pos)
        self.__timerLbl.setText(self.__formatTime(display_pos))
        self.positionUpdated.emit(display_pos)

        # Natural end detection.  Some backends (notably the Windows ffmpeg
        # backend without an audio device) never emit ``EndOfMedia``: they
        # simply stop advancing at ``duration``.  Reaching the end while we
        # still consider the track playing is therefore treated as a natural
        # finish; a later ``EndOfMedia`` becomes a no-op.
        if self.__isPlaying and end_duration > 0 and pos >= end_duration:
            self.__handlePlaybackFinished()

    def __handleMediaStatusChanged(self, status):
        value = _enum_value(status)
        if self.__awaitingNewMedia:
            if value in self._STATUS_READY or value == self._STATUS_LOADING:
                # The new source has reported itself: subsequent events belong
                # to it.
                self.__awaitingNewMedia = False
            elif value == self._STATUS_END:
                # A queued EndOfMedia from the previous track: ignore it, the
                # new source has not said anything yet.
                return
        if value in self._STATUS_READY:
            self.__positionCurrent = True
        elif value == self._STATUS_END:
            self.__handlePlaybackFinished()

    def __handlePlaybackFinished(self):
        # Natural end: reset to the beginning, but do not call
        # ``mediaPlayer.stop()`` again (the player already stopped) and do not
        # emit ``played(False)`` more than once.
        if self.__stopHandled:
            return
        if not self.__isPlaying:
            # A media that merely became "loaded/ended" without being played
            # (e.g. a queued notification from the previous track) is not a
            # natural end of playback.
            return
        self.__stopHandled = True
        self.__resetPlayback(stop_player=False)

    def __resetPlayback(self, stop_player):
        self.__isPlaying = False
        self.__seeking = False
        self.__wasPlayingBeforeDrag = False
        self.__positionCurrent = False
        self.__positionMs = 0

        # A manual stop always stops the backend.  A natural end usually means
        # the backend already stopped itself; if it did not (some backends
        # merely stop advancing at the end), stop it so playback cannot
        # silently continue from the beginning.
        if stop_player or _enum_value(self.__mediaPlayer.playbackState()) != self._STATE_STOPPED:
            self.__mediaPlayer.stop()
        try:
            self.__mediaPlayer.setPosition(0)
        except Exception:  # pragma: no cover - defensive, backend specific
            pass

        self.__setPlayButtonState(False)
        self.__stopBtn.setEnabled(False)
        self.__slider.setValue(0)
        self.__timerLbl.setText(self.__zeroTimeStr)

        self.positionUpdated.emit(0)
        self.played.emit(False)

    def __setPlayButtonState(self, playing):
        if playing:
            self.__playBtn.setIcon('ico/pause.svg')
            self.__playBtn.setObjectName('pause')
        else:
            self.__playBtn.setIcon('ico/play.svg')
            self.__playBtn.setObjectName('play')

    # ------------------------------------------------------------------
    # media selection
    # ------------------------------------------------------------------
    def setMedia(self, filename, title=None):
        # Invalidate everything that belongs to the previous track: bump the
        # token first, then cancel the pending read so a late result is
        # discarded even if it already reached the event queue.
        self.__mediaToken += 1
        self.__cancelDurationRead()
        # Drop references to tasks that already finished; a running task must
        # keep its Python reference until ``run`` returns, otherwise the
        # worker thread would touch a garbage collected object.
        for token in [t for t, task in self.__durationTasks.items() if task.is_finished]:
            self.__durationTasks.pop(token, None)
            self.__durationSignals.pop(token, None)
        self.__durationResolved = False
        self.__durationAuthoritative = False
        self.__durationMs = 0
        self.__backendDurationMs = 0

        # Reset UI / playback state of the old track before loading the new
        # one.  Switching tracks is not a stop request, so no ``played(False)``
        # is emitted here -- but the old track's progress must disappear.
        if self.__isPlaying:
            try:
                self.__mediaPlayer.stop()
            except Exception:  # pragma: no cover - defensive
                pass
        self.__isPlaying = False
        self.__stopHandled = False
        self.__positionCurrent = False
        self.__positionMs = 0
        self.__seeking = False
        self.__wasPlayingBeforeDrag = False

        self.__slider.setRange(0, 0)
        self.__slider.setValue(0)
        self.__slider.setPageStep(1)
        self.__slider.setEnabled(False)
        self.__timerLbl.setText(self.__zeroTimeStr)
        self.__curLenLbl.setText(self.__zeroTimeStr)
        self.__setPlayButtonState(False)
        self.__stopBtn.setEnabled(False)

        mediaContent = QUrl.fromLocalFile(str(filename))  # it also can be used as playlist
        self.__awaitingNewMedia = True
        self.__mediaPlayer.setSource(mediaContent)
        self.__hasMedia = True
        self.__playBtn.setEnabled(self.__controlsEnabled)

        if self.__title_label:
            if not self.__title_file_ext:
                name = pathlib.Path(filename).stem
            else:
                name = pathlib.Path(filename).name
            self.__title_label.setText(title if title else name)

        self.__startDurationRead(filename)

    def cleanTitle(self):
        if self.__title_label:
            self.__title_label.setText('')

    def getCurrentMediaPosition(self):
        return self.__mediaPlayer.position()

    def getCurrentMediaLength(self):
        return self.__slider.maximum()

    # ------------------------------------------------------------------
    # playback control
    # ------------------------------------------------------------------
    def play(self):
        if self.__isPlaying:
            return
        self.__isPlaying = True
        self.__stopHandled = False
        self.__positionCurrent = True
        # Once the backend already sees the new source, there is nothing left
        # to protect against stale status notifications.
        if _enum_value(self.__mediaPlayer.mediaStatus()) not in (self._STATUS_NO_MEDIA, self._STATUS_END):
            self.__awaitingNewMedia = False
        self.__setPlayButtonState(True)
        self.__mediaPlayer.play()
        self.played.emit(True)
        self.__stopBtn.setEnabled(self.__controlsEnabled)

    def pause(self):
        if not self.__isPlaying:
            return
        self.__isPlaying = False
        self.__setPlayButtonState(False)
        self.__mediaPlayer.pause()

    def togglePlayback(self):
        if not self.__hasMedia:
            return
        if self.__isPlaying:
            self.pause()
        else:
            self.play()

    def __toggleMute(self):
        self.__mute = not self.__mute
        self.__volume_slider.setEnabled(not self.__mute)

        if self.__mute:
            self.__volume_slider.setSliderPosition(0)
            self.__muteBtn.setIcon('ico/mute.svg')
        else:
            self.__volume_slider.setSliderPosition(self.__volume * 100)
            self.__muteBtn.setIcon('ico/volume.svg')

        self.__applyVolume()
        self.__muteBtn.setObjectName('mute')

    def stop(self):
        # Idempotent: a second call (or a call right after natural end) must
        # neither stop the player again nor emit ``played(False)`` twice.
        if self.__stopHandled:
            return
        if not self.__hasMedia and not self.__isPlaying:
            # Stopping an empty widget is a no-op rather than a spurious
            # ``played(False)``.
            return
        self.__stopHandled = True
        self.__resetPlayback(stop_player=True)

    # ------------------------------------------------------------------
    # teardown
    # ------------------------------------------------------------------
    def closeEvent(self, event):
        self.__cancelDurationRead()
        for token in [t for t, task in self.__durationTasks.items() if task.is_finished]:
            self.__durationTasks.pop(token, None)
            self.__durationSignals.pop(token, None)
        super().closeEvent(event)
