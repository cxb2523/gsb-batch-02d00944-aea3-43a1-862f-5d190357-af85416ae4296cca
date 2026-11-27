import audioread  # re-exported for backwards compatibility

from .compatWidgets import DefaultMediaSlider as MediaSlider
from .compatWidgets import DefaultSvgButton as SvgButton
from .durationReader import DurationReadSignals, DurationReadTask, read_duration_seconds
from .musicPlayerWidget import MusicPlayerWidget

__all__ = [
    'MusicPlayerWidget',
    'DurationReadTask',
    'DurationReadSignals',
    'read_duration_seconds',
    'MediaSlider',
    'SvgButton',
    'audioread',
]
