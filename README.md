# pyqt-music-player-widget
PyQt music player widget

## Requirements
PyQt6 >= 6.5.0

## Setup
`python -m pip install git+https://github.com/nikonru/pyqt-music-player-widget --upgrade`

## Included Packages
* <a href="https://github.com/beetbox/audioread.git">audioread</a>
* <a href="https://github.com/yjg30737/pyqt-media-slider.git">pyqt-media-slider</a> (optional)
* <a href="https://github.com/yjg30737/pyqt-svg-button.git">pyqt-svg-button</a> (optional)

`audioread` is used to get the full length of the media.  The read is performed
in a background thread (via `QThreadPool`) and is cancellable, so selecting a
new track never blocks the GUI and never lets the previous track's duration win.

The slider/button packages are used when the installed releases are PyQt6
based.  The published releases are PyQt5 only, so the widget falls back to its
own PyQt6 `MediaSlider`/`SvgButton` implementations in that case.

## Method/Signal Overview
* Methods - `play()`, `pause()`, `stop()`, `setMedia(filename, title=None)`, `togglePlayback()`
* Signals - `played(bool)`, `positionUpdated(int)`, `durationUpdated(int)`
* State - `isPlaying()`, `getVolume()`, `isMuted()`, `getCurrentMediaPosition()`, `getCurrentMediaLength()`

### Behaviour guarantees
* `setMedia()` is the single source of truth for the current track: it cancels
  any pending duration read, resets slider range/value, the current-time label
  and the playback state, so stale results can never overwrite the new track.
* Dragging the progress slider remembers the playback state at `pressed` time
  and restores it on `released`; the button icon/object name is never consulted.
* Natural end (`EndOfMedia`, or reaching the duration with a backend that does
  not emit it) and manual `stop()` both reset to the beginning and emit
  `played(False)` exactly once.  Repeated `stop()` calls are no-ops.
* A duration read failure falls back to `00:00` without raising.
* Volume and mute survive track changes; the progress slider is enabled only
  while a positive duration is known.

## Tests
```bash
python -m pytest
```
The suite runs head-less (`QT_QPA_PLATFORM=offscreen`), uses a fake multimedia
backend and locally generated short WAV files; it needs no audio hardware or
network access.

## Example
```python
from PyQt6.QtWidgets import QWidget, QVBoxLayout, QApplication, QFormLayout

from pyqt_music_player_widget import MusicPlayerWidget


class MusicPlayerExample(QWidget):
    def __init__(self):
        super().__init__()
        self.__initUi()

    def __initUi(self):

        lay = QFormLayout()
        lay.setContentsMargins(0, 0, 0, 0)

        self.__musicPlayerWidget = MusicPlayerWidget()

        lay = QVBoxLayout()
        lay.addWidget(self.__musicPlayerWidget)

        self.setLayout(lay)
        self.__musicPlayerWidget.setMedia("./music.mp3")


if __name__ == "__main__":
    import sys

    app = QApplication(sys.argv)
    player = MusicPlayerExample()
    player.show()
    sys.exit(app.exec())
```
