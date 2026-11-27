"""Shared pytest fixtures.

The test suite never touches audio hardware or the network:

* an offscreen Qt platform plugin is selected before PyQt6 is imported,
* a fake media player/audio output replaces the real multimedia backend,
* short WAV files are generated locally with the standard library,
* duration reads run either in a controllable fake thread pool or (for the
  end-to-end test) in a real pool with a locally generated file.
"""

import os
import struct
import sys
import wave
from pathlib import Path

# Must be set before any PyQt6 import (Qt reads it when constructing QApplication).
os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

import pytest  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from PyQt6.QtWidgets import QApplication  # noqa: E402


@pytest.fixture(scope="session")
def qapp():
    app = QApplication.instance() or QApplication([])
    yield app


@pytest.fixture
def make_wav(tmp_path):
    """Create a short mono WAV file and return its path."""

    def _make(name="track.wav", seconds=1.0, rate=8000, frequency=440):
        path = tmp_path / name
        frames = bytearray()
        total = int(rate * seconds)
        for i in range(total):
            value = int(3000 * ((i * frequency * 2) % rate < rate / 2))
            frames.extend(struct.pack("<h", value - 3000 if value else -3000))
        with wave.open(str(path), "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(rate)
            handle.writeframes(bytes(frames))
        return path

    return _make
