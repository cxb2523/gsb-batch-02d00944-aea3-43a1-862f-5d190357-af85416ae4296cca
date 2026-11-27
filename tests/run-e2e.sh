#!/usr/bin/env bash
# 运行浏览器内验收测试（无头 Chrome）。
# 用法: tests/run-e2e.sh
# 依赖: Chrome（可用 CHROME 环境变量覆盖路径）。
#
# 说明: 无头 Chrome 在 --virtual-time-budget 下不会持续产生原生 rAF 帧，
# 因此生成 e2e-index.html（index.html 的副本）时注入一个 setTimeout 驱动
# 的 rAF 垫片；被测的游戏逻辑（tetris.js / GameLoopManager.js 等）原样运行。
set -u
cd "$(dirname "$0")/.."
CHROME="${CHROME:-C:/Program Files/Google/Chrome/Application/chrome.exe}"

# 1) 生成 e2e-index.html：注入 rAF 垫片（<head> 后）与驱动脚本（</body> 前）
sed -e 's|<head>|<head><script>window.requestAnimationFrame=cb=>setTimeout(()=>cb(performance.now()),16);window.cancelAnimationFrame=id=>clearTimeout(id);</script>|' \
    -e 's|</body>|<script src="tests/e2e-driver.js"></script></body>|' \
    index.html > e2e-index.html

URL="file:///$(cygpath -m "$PWD/e2e-index.html" 2>/dev/null || echo "$PWD/e2e-index.html" | sed 's|^/||')"
"$CHROME" --headless=new --disable-gpu --no-first-run \
    --allow-file-access-from-files \
    --virtual-time-budget=45000 \
    --dump-dom "$URL" 2>/dev/null > tests/e2e-output.html

# 2) 提取结果
sed -n '/<pre id="e2e-results">/,/<\/pre>/p' tests/e2e-output.html | sed 's/<[^>]*>//g'
if grep -q '<title>E2E ALL PASS</title>' tests/e2e-output.html; then
    echo "E2E: ALL PASS"
else
    echo "E2E: FAILED (see results above)"
    exit 1
fi
