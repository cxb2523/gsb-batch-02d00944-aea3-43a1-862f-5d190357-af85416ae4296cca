# -*- coding: utf-8 -*-
"""会话化媒体加载的验收测试。

使用可控的假 VLC 事件源（不依赖真实 VLC、硬件或网络）验证：
1. 连续切换两个文件后，窗口标题与进度条/时间显示属于后一个文件；
2. 旧会话的解析/结束/错误事件到达时不改变当前标题、不清空进度；
3. 关闭后无残留定时器回调，重复关闭不报错。

运行方式（offscreen，无需显示环境）：
    python -m unittest test_media_player_sessions -v
"""

import os
import sys
import types
import unittest

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")


# --------------------------------------------------------------------------
# 假 VLC 模块：可控的事件源
# --------------------------------------------------------------------------

class FakeEventManager:
    def __init__(self):
        self.handlers = {}

    def event_attach(self, event_type, callback):
        self.handlers.setdefault(event_type, []).append(callback)

    def event_detach(self, event_type, callback):
        callbacks = self.handlers.get(event_type, [])
        if callback in callbacks:
            callbacks.remove(callback)

    def fire(self, event_type):
        for callback in list(self.handlers.get(event_type, [])):
            callback(None)


class FakeMedia:
    def __init__(self, path):
        self.path = path
        self.meta = {}
        self.released = False
        self._em = FakeEventManager()

    def event_manager(self):
        return self._em

    def parse_with_options(self, flags, timeout):
        self.parse_requested = True

    def get_meta(self, meta_key):
        return self.meta.get(meta_key)

    def release(self):
        self.released = True


class FakeMediaPlayer:
    def __init__(self):
        self.media = None
        self.playing = False
        self.released = False
        self.stop_count = 0
        self.position = 0.0
        self.time_ms = 0
        self.length_ms = 0
        self.volume = 50
        self._em = FakeEventManager()

    def event_manager(self):
        return self._em

    def set_media(self, media):
        self.media = media

    def play(self):
        self.playing = True
        return 0

    def pause(self):
        self.playing = False

    def stop(self):
        self.playing = False
        self.stop_count += 1

    def is_playing(self):
        return self.playing

    def get_position(self):
        return self.position

    def set_position(self, pos):
        self.position = pos

    def get_time(self):
        return self.time_ms

    def set_time(self, t):
        self.time_ms = t

    def get_length(self):
        return self.length_ms

    def audio_get_volume(self):
        return self.volume

    def audio_set_volume(self, v):
        self.volume = v

    def set_hwnd(self, hwnd):
        pass

    def video_set_mouse_input(self, enabled):
        pass

    def video_set_key_input(self, enabled):
        pass

    def release(self):
        self.released = True


class FakeInstance:
    def __init__(self):
        self.released = False
        self.player = FakeMediaPlayer()
        self.created_media = []

    def media_player_new(self):
        return self.player

    def media_new(self, path):
        media = FakeMedia(path)
        self.created_media.append(media)
        return media

    def release(self):
        self.released = True


def make_fake_vlc_module():
    module = types.ModuleType("vlc")

    class EventType:
        MediaPlayerEndReached = "EndReached"
        MediaPlayerEncounteredError = "Error"
        MediaParsedChanged = "ParsedChanged"

    class MediaParseFlag:
        local = 0x01

    class Meta:
        Title = "Title"

    module.EventType = EventType
    module.MediaParseFlag = MediaParseFlag
    module.Meta = Meta
    module.Instance = lambda *args, **kwargs: FakeInstance()
    return module


sys.modules["vlc"] = make_fake_vlc_module()

import media_player_pyside6 as mp
from PySide6.QtWidgets import QApplication, QMessageBox


def get_app():
    app = QApplication.instance()
    if app is None:
        app = QApplication([])
    return app


class MediaPlayerSessionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = get_app()

    def setUp(self):
        self.player = mp.MediaPlayer()
        self.fake_instance = self.player.instance
        self.fake_player = self.player.mediaplayer

    def tearDown(self):
        self.player.close()
        self.app.processEvents()

    # 辅助：处理 Qt 事件队列（含 QTimer.singleShot(0) 投递的回调）
    def pump(self):
        self.app.processEvents()
        self.app.sendPostedEvents()
        self.app.processEvents()

    def test_rapid_switch_title_belongs_to_second_file(self):
        p = self.player
        p.load_file("/media/a.mp4")
        media_a = self.fake_instance.created_media[-1]
        media_a.meta[mp.vlc.Meta.Title] = "Title A"
        # 模拟旧会话已发出但尚未处理的解析回调
        stale_parsed_cb = list(media_a._em.handlers[mp.vlc.EventType.MediaParsedChanged])[0]

        p.load_file("/media/b.mp4")
        media_b = self.fake_instance.created_media[-1]
        media_b.meta[mp.vlc.Meta.Title] = "Title B"

        self.assertEqual(p.windowTitle(), "b.mp4")
        # 旧媒体已被解除事件并释放
        self.assertTrue(media_a.released)
        self.assertFalse(media_a._em.handlers.get(mp.vlc.EventType.MediaParsedChanged))

        # 旧会话的解析回调到达：不得改变当前标题
        stale_parsed_cb(None)
        self.pump()
        self.assertEqual(p.windowTitle(), "b.mp4")

        # 当前会话的解析事件：正常更新标题
        media_b._em.fire(mp.vlc.EventType.MediaParsedChanged)
        self.pump()
        self.assertEqual(p.windowTitle(), "Title B")

    def test_progress_and_time_belong_to_second_file(self):
        p = self.player
        p.load_file("/media/a.mp4")
        p.load_file("/media/b.mp4")

        self.fake_player.position = 0.5
        self.fake_player.time_ms = 30_000
        self.fake_player.length_ms = 60_000
        p.update_ui()
        self.assertEqual(p.positionslider.value(), 500)
        self.assertEqual(p.timelabel.text(), "00:30 / 01:00")

    def test_stale_end_event_does_not_clear_new_session(self):
        p = self.player
        p.load_file("/media/a.mp4")
        stale_session = p._session_id
        p.load_file("/media/b.mp4")

        # 新文件正在播放，进度条有进度
        self.fake_player.position = 0.4
        self.fake_player.time_ms = 20_000
        self.fake_player.length_ms = 50_000
        p.update_ui()
        self.assertEqual(p.positionslider.value(), 400)
        self.assertTrue(p.timer.isActive())
        self.assertEqual(p.playbutton.text(), "Pause")

        # 旧会话的结束事件到达：不得清空进度、不得停止新会话
        p.on_end_reached(stale_session)
        self.assertEqual(p.positionslider.value(), 400)
        self.assertEqual(p.timelabel.text(), "00:20 / 00:50")
        self.assertTrue(p.timer.isActive())
        self.assertEqual(p.playbutton.text(), "Pause")

        # 当前会话的结束事件：正常停止
        p.on_end_reached(p._session_id)
        self.assertEqual(p.positionslider.value(), 0)
        self.assertEqual(p.timelabel.text(), "00:00 / 00:00")
        self.assertFalse(p.timer.isActive())
        self.assertEqual(p.playbutton.text(), "Play")

    def test_stale_error_event_ignored(self):
        p = self.player
        p.load_file("/media/a.mp4")
        stale_session = p._session_id
        p.load_file("/media/b.mp4")
        self.assertTrue(p.timer.isActive())

        warnings = []
        original = QMessageBox.warning
        QMessageBox.warning = staticmethod(lambda *a, **k: warnings.append(a))
        try:
            p.on_error(stale_session)
        finally:
            QMessageBox.warning = original

        # 过期错误事件：不停止播放、不弹窗
        self.assertEqual(warnings, [])
        self.assertTrue(p.timer.isActive())
        self.assertEqual(p.playbutton.text(), "Pause")

    def test_player_event_callback_marks_current_session(self):
        # 经 VLC 事件管理器路径触发结束事件，作用于当前会话
        p = self.player
        p.load_file("/media/a.mp4")
        self.assertTrue(p.timer.isActive())
        self.fake_player._em.fire(mp.vlc.EventType.MediaPlayerEndReached)
        self.assertFalse(p.timer.isActive())
        self.assertEqual(p.playbutton.text(), "Play")

    def test_close_releases_resources_and_is_idempotent(self):
        p = self.player
        p.load_file("/media/a.mp4")
        media = self.fake_instance.created_media[-1]
        p.timer.start()
        p.hide_timer.start()

        p.close()
        self.assertFalse(p.timer.isActive())
        self.assertFalse(p.hide_timer.isActive())
        self.assertTrue(media.released)
        self.assertTrue(self.fake_player.released)
        self.assertTrue(self.fake_instance.released)
        self.assertIsNone(p.media)
        self.assertIsNone(p.mediaplayer)
        self.assertIsNone(p.instance)

        # 重复关闭不报错
        p.close()
        p.closeEvent(type("E", (), {"accept": lambda self: None})())

        # 关闭后旧会话事件不产生任何影响
        p.on_end_reached(0)
        p.on_media_parsed(None, 0)

    def test_no_leftover_timer_callbacks_after_close(self):
        p = self.player
        p.load_file("/media/a.mp4")
        self.assertTrue(p.timer.isActive())
        p.close()
        self.pump()
        # 关闭后定时器均已停止，update_ui 不再被触发
        self.assertFalse(p.timer.isActive())
        self.assertFalse(p.hide_timer.isActive())


if __name__ == "__main__":
    unittest.main()
