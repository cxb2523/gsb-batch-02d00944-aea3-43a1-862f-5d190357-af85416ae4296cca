# Changelog

## Unreleased

- Keep per-event custom sounds consistent across upload → IndexedDB/localStorage persistence → player decode cache. Re-uploading the same event now always supersedes the previous audio, concurrent uploads resolve to the last submission (slow decodes can no longer overwrite a later one), and restoring the default clears the player's custom buffer so playback falls back to the built-in synthesized sound.
- A failed decode now leaves the previous assignment and cache untouched, and a failed IndexedDB write rolls the decode cache back to the stored bytes instead of leaving playback and metadata out of sync.

## 0.1.2 - 2026-08-21

- Fix the plugin settings card on DeepSeek Harness hosts using the rc.7+ `settingsScope` and keyed settings-slot contract.
- Keep older hosts without `settingsScope` gracefully card-free while lifecycle sounds continue to work.
- Add regression coverage for the Host settings namespace key and the older-host fallback.

The source fix is merged in `main` as [PR #2](https://github.com/Laplace-bit/dsh-bell-notify/pull/2). The next npm release should include this fix before broad promotion.
