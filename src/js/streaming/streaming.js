import Hlsjs from './hls';
import Dash from './dash';
import Live from './live';
import { MimetypesKind } from '../utils/mimetypes';

class Streaming {
  constructor(player) {
    this.player = player;

    this.hls = null;
    this.dash = null;
    this.hlsController = null;
    this.dashController = null;
    this.generation = 0;

    this.live = new Live(player);
  }

  init = () => {
    const { player } = this;
    const generation = ++this.generation;

    const initController = (controller, type) => {
      controller
        .load()
        .then(() => {
          // The source changed, was paused or the player was destroyed while
          // the adapter script was still loading. Never initialize an
          // adapter for a generation that is no longer current.
          if (generation !== this.generation) {
            return;
          }

          const instance = controller.init() || null;

          if (generation === this.generation) {
            this[type] = instance;
          } else {
            controller.detach();
          }
        })
        .catch((error) => {
          // Stale load failures belong to a previous source/request and must
          // never touch the current player or its replacement source.
          if (generation !== this.generation) {
            return;
          }

          if (!player.ready) {
            return;
          }

          player.debug.error(error);
          controller.detach();

          const message = /not supported/i.test(error.message)
            ? player.config.captions.mediaErrorUnsupported
            : player.config.captions.mediaErrorNetwork;
          player.failSource(message);
        });
    };

    switch (player.currentSource.type) {
      case MimetypesKind.mpd:
        this.dashController = new Dash(player, generation);
        initController(this.dashController, 'dash');

        break;
      case MimetypesKind.m3u8:
      case MimetypesKind.m3u8_2:
        this.hlsController = new Hlsjs(player, generation);
        initController(this.hlsController, 'hls');

        break;
    }
  };

  detach = () => {
    this.generation++;

    this.dashController?.detach();
    this.hlsController?.detach();

    this.dashController = null;
    this.hlsController = null;
    this.dash = null;
    this.hls = null;

    this.live.destroy();
  };

  destroy = () => {
    this.detach();
    this.player = null;
  };
}

export default Streaming;
