# Offline tests

Self-contained checks for the offline startup path (`sw.js` + the loader in
`index.html`). No dependencies and no browser needed: `sw.js` and the loader
helpers run inside a Node `vm` context against a small emulation of Cache
Storage, `fetch`, `Request`, `Response` and the service-worker events.

```sh
node tests/run.js          # everything
node tests/sw-offline.test.js
node tests/loader-marker.test.js
node tests/check-syntax.js
```

| File | Covers |
| --- | --- |
| `sw-offline.test.js` | First online install then offline boot; incomplete-asset notice; empty-shell notice; single core 404 / hanging fetch during install; activation pruning old shells while keeping `gdwasm-assets`; keeping the last good shell on an offline update; newer in-flight shells surviving an older activate; concurrent update/activate consistency; cross-origin and non-core requests untouched; `?sw=0`-style bypass; refresh on online navigation; legacy manifest-only asset cache; `gd-assets-ready` message; build mismatch between shell and assets. |
| `loader-marker.test.js` | The `__gd_assets_ready__` marker written by the page loader: absent while a required chunk is missing, written once complete, invalidated when the build id changes, de-duplicated required list. |
| `check-syntax.js` | Parses every executable inline script in `index.html` plus `sw.js` and the tests. |

The tests drive the real, unmodified `sw.js` and the real loader functions
extracted from `index.html`, so a behavioural regression in either shows up
here. They are also run by `.github/workflows/node.js.yml`.
