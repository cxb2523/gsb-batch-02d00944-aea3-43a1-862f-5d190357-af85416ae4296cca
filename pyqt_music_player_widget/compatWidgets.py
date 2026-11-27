"""PyQt6 native slider/button widgets used by :class:`MusicPlayerWidget`.

The published ``pyqt-media-slider`` and ``pyqt-svg-button`` releases are built
on top of PyQt5.  Embedding a PyQt5 widget inside a PyQt6 layout is not
possible, so this module uses those implementations only when they are really
based on PyQt6 and otherwise falls back to the small, API compatible
implementations below.
"""

import pathlib

from PyQt6.QtCore import Qt, pyqtSignal
from PyQt6.QtGui import QIcon
from PyQt6.QtWidgets import QPushButton, QSlider

_PACKAGE_ROOT = pathlib.Path(__file__).resolve().parent

_SLIDER_STYLE = """
QSlider {
    margin: 3px;
}

QSlider::groove:horizontal {
    border: 1px solid #999999;
    height: 3px;
    background: qlineargradient(x1:0, y1:0, x2:0, y2:1, stop:0 #B1B1B1, stop:1 #c4c4c4);
    margin: 2px;
}

QSlider::handle:horizontal {
    background: qlineargradient(x1:0, y1:0, x2:1, y2:1, stop:0 #b4b4b4, stop:1 #8f8f8f);
    border: 1px solid #5c5c5c;
    width: 6px;
    margin: -6px;
    border-radius: 3px;
}
"""


def _resolve_resource(icon: str) -> str:
    """Resolve a resource path relative to this package when it is relative."""

    path = pathlib.Path(str(icon))
    if not path.is_absolute():
        candidate = _PACKAGE_ROOT / path
        if candidate.exists() or not path.exists():
            path = candidate
    return path.as_posix()


class MediaSlider(QSlider):
    """PyQt6 counterpart of ``pyqt_media_slider.mediaSlider.MediaSlider``."""

    pressed = pyqtSignal(int)
    dragged = pyqtSignal(int)
    released = pyqtSignal(int)

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.__pressed = False
        self.setOrientation(Qt.Orientation.Horizontal)
        self.setStyleSheet(_SLIDER_STYLE)
        self.setRange(0, 10000)
        self.setMouseTracking(True)

    def __position_to_value(self, event) -> int:
        try:
            x = event.position().x()
        except AttributeError:  # pragma: no cover - Qt5 style event
            x = event.pos().x()

        width = self.width()
        if width <= 0:  # not laid out yet
            return int(self.value())

        mid = width / 2

        if x > mid:
            x += min(3, (x - mid) / (mid / 3))
        elif mid > x > 0:
            x -= min(3, mid / x)

        value = self.minimum() + (self.maximum() - self.minimum()) * x / width
        if value < self.minimum():
            value = self.minimum()
        elif value >= self.maximum():
            value = self.maximum()
        value = int(value)
        self.setValue(value)
        return value

    def mousePressEvent(self, event):
        if event.button() == Qt.MouseButton.LeftButton:
            self.__pressed = True
            event.accept()
            value = self.__position_to_value(event)
            self.pressed.emit(value)
            return
        super().mousePressEvent(event)

    def mouseMoveEvent(self, event):
        if self.__pressed:
            event.accept()
            value = self.__position_to_value(event)
            self.dragged.emit(value)
            return
        super().mouseMoveEvent(event)

    def mouseReleaseEvent(self, event):
        if event.button() == Qt.MouseButton.LeftButton:
            self.__pressed = False
            event.accept()
            value = self.__position_to_value(event)
            self.released.emit(value)
            return
        super().mouseReleaseEvent(event)


class SvgButton(QPushButton):
    """PyQt6 counterpart of ``pyqt_svg_button.svgButton.SvgButton``.

    Only the behaviour used by the music player widget is implemented: an
    icon path can be given as a string and is rendered through a style sheet.
    """

    def __init__(self, base_widget=None, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.__icon = ''
        self.__size = 24
        self.__padding = self.__size // 10
        self.__border_radius = self.__size // 10
        self.__hover_color = '#DDDDDD'
        self.__pressed_color = '#FFFFFF'
        self.__apply_style()

    def __apply_style(self) -> None:
        self.setStyleSheet(
            f'''
            QAbstractButton
            {{
            border: 0;
            width: {self.__size};
            height: {self.__size};
            image: url({self.__icon});
            background-color: transparent;
            border-radius: {self.__border_radius};
            padding: {self.__padding};
            }}
            QAbstractButton:hover
            {{
            background-color: {self.__hover_color};
            }}
            QAbstractButton:pressed
            {{
            background-color: {self.__pressed_color};
            }}
            '''
        )

    def setIcon(self, icon):  # noqa: N802 - mirror the third party API
        if isinstance(icon, QIcon):
            # Preserve normal QPushButton behaviour for real icons.
            super().setIcon(icon)
            self.__icon = ''
            self.__apply_style()
            return
        self.__icon = _resolve_resource(icon)
        self.__apply_style()

    def setPadding(self, padding: int) -> None:  # noqa: N802
        self.__padding = int(padding)
        self.__apply_style()

    def setBorderRadius(self, border_radius: int) -> None:  # noqa: N802
        self.__border_radius = int(border_radius)
        self.__apply_style()

    def setAsCircle(self) -> None:  # noqa: N802
        self.setBorderRadius(self.height() // 2)


def _is_pyqt6_slider(cls) -> bool:
    try:
        return issubclass(cls, QSlider)
    except TypeError:
        return False


def _is_pyqt6_button(cls) -> bool:
    try:
        return issubclass(cls, QPushButton)
    except TypeError:
        return False


def _declares_pyqt6(distribution: str) -> bool:
    """Best-effort check whether *distribution* supports PyQt6.

    The published slider/button packages are PyQt5 based.  Importing them in a
    PyQt6 process pulls in PyQt5 (two Qt bindings in one process is fragile),
    so the metadata is inspected *before* any import is attempted.
    """

    try:
        from importlib import metadata
    except ImportError:  # pragma: no cover - Python < 3.8
        return False

    try:
        requires = metadata.requires(distribution) or []
    except metadata.PackageNotFoundError:
        return False
    return any('PyQt6' in requirement for requirement in requires)


def _load_external_widgets():
    """Return external widgets when they are PyQt6 compatible, else ``None``."""

    if not (_declares_pyqt6('pyqt-media-slider') and _declares_pyqt6('pyqt-svg-button')):
        return None

    try:
        from pyqt_media_slider.mediaSlider import MediaSlider as ExternalSlider
        from pyqt_svg_button.svgButton import SvgButton as ExternalButton
    except Exception:
        return None

    if _is_pyqt6_slider(ExternalSlider) and _is_pyqt6_button(ExternalButton):
        return ExternalSlider, ExternalButton
    return None


_external = _load_external_widgets()
if _external is None:
    DefaultMediaSlider = MediaSlider
    DefaultSvgButton = SvgButton
else:  # pragma: no cover - only used when PyQt6 based releases are installed
    DefaultMediaSlider, DefaultSvgButton = _external
