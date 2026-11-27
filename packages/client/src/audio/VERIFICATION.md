# Audio switch runtime verification

The Sound / Music / Speech switches are applied **immediately** while the game
is running, via change listeners registered in `context.ts` and `music.ts`
through `onSettingsChange` in `game/settings.ts` — no per-frame polling.

| Switch  | Turned off while active                          | Turned back on                                         |
| ------- | ------------------------------------------------ | ------------------------------------------------------ |
| Sound   | every one-shot SFX graph is `stop()` + disconnect | `play()` works again; stopped nodes are never revived |
| Music   | all scheduled/playing voices stop + disconnect    | the next bar boundary schedules exactly one new bar    |
| Speech  | `speechSynthesis.cancel()` drops pending speech   | new utterances speak normally                          |

Music beat timing (`musicEndTime` / `currentBar` in `music.ts`) keeps
advancing while muted, but no voices are queued, so resume never replays a
backlog of bars and the bar counter stays correct.

## 1. Browser console (manual acceptance)

1. `npm start`, open the dev build (the watch task serves the debug bundle,
   where `process.env.NODE_ENV === "development"`).
2. In the browser console, use the dev helpers:

   ```js
   audioDebug.state(); // {sound: true, music: true, speech: true}
   audioDebug.toggleSound(); // running SFX stop instantly
   audioDebug.toggleMusic(); // scheduled music voices stop instantly
   audioDebug.toggleSpeech(); // any spoken line is cancelled
   // call the same helper again to toggle back on: playback resumes
   // (music resumes at the next bar, no burst of missed bars)
   ```

   The settings panel buttons (🔊 / 🎵 / 💬) exercise the exact same
   `toggleSettingsFlag` path. Direct flag edits work too:

   ```js
   toggleSettingsFlag(SettingFlag.Music); // modules are bundled, so use the
   // on-screen buttons if the symbol is not exposed on the console scope
   ```

3. Observable results:
   - Fire weapons / walk around, toggle Sound off → all current SFX silence at
     once; toggle on → new SFX play, no doubled sounds.
   - Toggle Music off mid-bar → silence immediately; watch the console with the
     dev frame stats on, wait several bars, toggle on → only one bar starts,
     no catch-up burst and no skipped beat.
   - Trigger a kill line (Speech), toggle Speech off mid-sentence → speech
     stops immediately; on → later lines play.

## 2. Automated node harness (repeatable, no browser)

A mock Web Audio / SpeechSynthesis harness drives the real modules and asserts
node lifecycle, beat-clock and spatial-pan behavior (16 checks):

```sh
# from the repo root, with node_modules installed
node scripts/audio-verify/run.cjs
```

Sources live in `scripts/audio-verify/` (`mocks.js` = Web Audio / speech mocks,
`entry.mjs` = assertions, `run.cjs` = esbuild bundle + runner). The generated
`bundle.mjs` is git-ignored.

It bundles `audio/context.ts`, `audio/music.ts` and `game/settings.ts` with
esbuild against mocked `AudioContext` / `speechSynthesis`, then verifies:

- Sound off stops and disconnects every active one-shot; `play()` is a no-op
  while muted; natural `onended` also disconnects (no node leak).
- Speech off calls `speechSynthesis.cancel()` once; `speak()` is a no-op while
  muted and works again after re-enabling.
- Music off stops/disconnects every scheduled voice; muted bar windows queue
  zero voices while the clock keeps advancing; re-enabling schedules exactly
  one bar (≤ 40 voices) and never double-schedules inside a bar.
- Rapid 20× toggling never throws and leaves no orphan/disconnected-leak nodes.
- `playAt`-style pan/distance values reach the panner/gain unchanged and still
  route through `audioMaster` (spatial positioning preserved).

## 3. Static checks

```sh
npm run typecheck # must exit 0
npx eslint packages/client/src/audio packages/client/src/game/settings.ts
```

The `audioDebug` console helpers are wrapped in a
`process.env.NODE_ENV === "development"` block, so the minified production
bundle eliminates them completely.
