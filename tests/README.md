# 循环/控制状态同步 — 浏览器验收

本目录包含「AI 对战中接管/暂停/退出」修复的可复现验收。

## 自动验收（无头 Chrome）

```bash
# 单元层：真实 GameLoopManager + 模拟状态标志，覆盖四条验收路径
"C:/Program Files/Google/Chrome/Application/chrome.exe" \
  --headless=new --disable-gpu --no-first-run --allow-file-access-from-files \
  --virtual-time-budget=20000 --dump-dom \
  "file:///$PWD/tests/game-loop-manager.test.html" | grep -A4 '"passed"'

# 集成层：真实页面（index.html 副本）+ 真实 DOM 事件驱动
bash tests/run-e2e.sh
```

预期：单元测试 14/14 通过；E2E 输出 `E2E: ALL PASS`（17/17）。

说明：无头 Chrome 在 `--virtual-time-budget` 下不会持续产生原生
`requestAnimationFrame` 帧，因此两个测试都注入了由 `setTimeout` 驱动的
rAF 垫片；被测的游戏逻辑（`tetris.js`、`GameLoopManager.js` 等）原样运行。
真实浏览器中使用原生 rAF，逻辑路径完全一致。

## 手动验收（真实浏览器）

页面暴露只读状态钩子 `window.__tetrisDebug.getState()`（控制台可用），
字段：`isPaused / aiVsAiMode / playerTakingControl / dropInterval /
dropCounter / loopRunning / pieceY` 等。

1. **正常路径**：开局 → 点 "AI vs AI" → 跳过下注 → 按 `T`（或 Take
   Control）。预期：接管瞬间方块不立即掉格；之后按当前等级间隔
   （level 1 = 1000ms）稳定下落；`dropCounter` 从 0 重新累积。
2. **边界路径**：接管状态下等 `dropCounter` 超过约 300ms 后按 `P` 暂停，
   等待超过 2 秒（>2 个下落间隔）再按 `P` 恢复。预期：暂停期间
   `pieceY` 与 `dropCounter` 完全不变；恢复后约 `(1000 - 暂停时
   dropCounter)`ms 掉第一格，且不会连续掉多格。
3. **负向路径**：点 "Exit AI Mode" → 点 Start 开新局。预期：
   `aiVsAiMode=false`，不接管也会按等级间隔自动下落。
4. **并发路径**：AI 对战中快速交替按 `T` 和 `P` 十余次，最后停在
   「接管中、未暂停」。预期：`loopRunning` 始终为 true（无双循环、
   无停摆），方块每次只掉一格，无跳格。
