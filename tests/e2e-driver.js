/**
 * E2E acceptance driver — runs inside e2e-index.html (a generated copy of
 * index.html with an rAF shim for headless virtual time). Drives the REAL
 * page exactly like a player: DOM button clicks and keyboard events.
 *
 * Covers the four acceptance paths:
 *   N = 正常路径  接管后按当前等级间隔下落，不立即掉格
 *   P = 边界路径  暂停超过一个间隔再恢复，从剩余间隔继续，不连掉多格
 *   C = 并发路径  快速连续切换接管与暂停，无双循环、无跳格
 *   X = 负向路径  退出 AI 模式后自动下落恢复
 */
(async () => {
    const results = [];
    const check = (name, cond, detail) =>
        results.push({ name, pass: !!cond, detail: detail || '' });
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const S = () => window.__tetrisDebug.getState();
    const key = k => document.dispatchEvent(
        new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

    try {
        // 等待游戏初始化
        while (!window.__tetrisDebug) await sleep(50);
        await sleep(200);

        // ---------- 进入 AI 对战 ----------
        document.getElementById('ai-vs-ai-btn').click();
        await sleep(300);
        const cancelBetBtn = document.getElementById('cancel-bet-btn');
        if (cancelBetBtn) cancelBetBtn.click(); // 跳过下注直接开赛
        let waited = 0;
        while (!(S().aiVsAiMode && S().hasPiece) && waited < 6000) {
            await sleep(100); waited += 100;
        }
        check('E0 进入 AI 对战', S().aiVsAiMode && S().hasPiece, JSON.stringify(S()));
        await sleep(800); // 让 AI 自己走一会儿

        // ---------- N: 正常路径 —— 接管 ----------
        key('t');
        await sleep(50);
        const s0 = S();
        check('N1 接管状态同步', s0.playerTakingControl === true && s0.aiVsAiMode === true,
            JSON.stringify(s0));
        const y0 = s0.pieceY;
        await sleep(400); // 远小于 level 1 的 1000ms 间隔
        check('N2 接管瞬间不立即掉格', S().pieceY === y0,
            `y0=${y0} y=${S().pieceY}`);
        let sawFall = false;
        for (let t = 0; t < 1400; t += 50) { // 窗口覆盖一个完整间隔
            await sleep(50);
            if (S().pieceY !== y0) { sawFall = true; break; }
        }
        check('N3 接管后按当前等级间隔下落', sawFall, `y0=${y0} y=${S().pieceY}`);
        check('N4 接管后循环在运行', S().loopRunning === true, '');

        // ---------- P: 边界路径 —— 暂停超过一个间隔再恢复 ----------
        let w = 0;
        while (S().dropCounter < 300 && w < 3000) { await sleep(50); w += 50; }
        const before = S();          // 与 key('p') 之间无 await，同一帧读取
        const counterAtPause = before.dropCounter;
        const yPause = before.pieceY;
        key('p');
        await sleep(50);
        const sp = S();
        check('P1 暂停后循环停止', sp.isPaused === true && sp.loopRunning === false,
            JSON.stringify(sp));
        await sleep(2500); // 暂停时长超过两个完整下落间隔
        const during = S();
        check('P2 暂停期间不掉格', during.pieceY === yPause,
            `yPause=${yPause} y=${during.pieceY}`);
        check('P3 暂停期间下落计时不推进', Math.abs(during.dropCounter - counterAtPause) < 1,
            `pause=${counterAtPause.toFixed(0)} resume=${during.dropCounter.toFixed(0)}`);
        key('p');
        await sleep(30);
        const tr = performance.now();
        let yLast = S().pieceY;
        const fallTimes = [];
        for (let t = 0; t < 2500; t += 40) {
            await sleep(40);
            const y = S().pieceY;
            if (y !== yLast) { fallTimes.push(Math.round(performance.now() - tr)); yLast = y; }
        }
        const expected = Math.round(1000 - counterAtPause);
        check('P4 恢复后从剩余间隔继续',
            fallTimes.length >= 1 && fallTimes[0] > expected - 350 && fallTimes[0] < expected + 350,
            `first=${fallTimes[0]}ms expected≈${expected}ms`);
        check('P5 恢复后不连续掉多格',
            fallTimes.length < 2 || (fallTimes[1] - fallTimes[0]) > 700,
            `falls=${fallTimes.join(',')}`);

        // ---------- C: 并发路径 —— 快速连续切换接管与暂停 ----------
        for (let i = 0; i < 3; i++) { key('t'); key('p'); key('t'); key('p'); }
        for (let i = 0; i < 4; i++) { await sleep(30); key('p'); key('t'); }
        await sleep(100);
        if (S().isPaused) key('p');
        if (!S().playerTakingControl) key('t');
        await sleep(100);
        const sc = S();
        check('C1 快速切换后状态一致',
            sc.isPaused === false && sc.playerTakingControl === true && sc.loopRunning === true,
            JSON.stringify(sc));
        let yPrev = S().pieceY;
        let running = true, noJump = true, falls = 0;
        for (let t = 0; t < 2200; t += 40) {
            await sleep(40);
            const s = S();
            if (!s.loopRunning) running = false;
            if (s.pieceY !== null && yPrev !== null && s.pieceY !== yPrev) {
                falls++;
                if (s.pieceY - yPrev > 1) noJump = false; // 同帧掉多格 = 跳格
            }
            yPrev = s.pieceY;
        }
        check('C2 切换后循环持续运行（无双循环/停摆）', running, '');
        check('C3 无跳格（单步最多一格）', noJump, '');
        check('C4 切换后下落仍推进', falls >= 1, `falls=${falls}`);

        // ---------- X: 负向路径 —— 退出 AI 模式 ----------
        document.getElementById('exit-ai-mode-btn').click();
        await sleep(100);
        const se = S();
        check('X1 退出后状态同步',
            se.aiVsAiMode === false && se.playerTakingControl === false &&
            se.gameOver === true && se.loopRunning === false,
            JSON.stringify(se));
        document.getElementById('start-btn').click();
        await sleep(200);
        const sn = S();
        check('X2 新游戏为非 AI 模式',
            sn.aiVsAiMode === false && sn.hasPiece === true && sn.gameOver === false,
            JSON.stringify(sn));
        const yStart = S().pieceY;
        let fell = false;
        for (let t = 0; t < 2600; t += 50) {
            await sleep(50);
            const y = S().pieceY;
            if (y !== null && yStart !== null && y > yStart) { fell = true; break; }
        }
        check('X3 退出 AI 后自动下落恢复', fell, `yStart=${yStart} y=${S().pieceY}`);
    } catch (err) {
        results.push({ name: 'EXCEPTION', pass: false, detail: String(err && err.stack || err) });
    }

    const passed = results.filter(r => r.pass).length;
    const pre = document.createElement('pre');
    pre.id = 'e2e-results';
    pre.textContent = JSON.stringify({ passed, total: results.length, results }, null, 2);
    document.body.appendChild(pre);
    document.title = passed === results.length ? 'E2E ALL PASS' : 'E2E FAILED';
})();
