'use strict';

/**
 * GameLoopManager - Manages game lifecycle and main loop
 *
 * Invariants enforced here:
 * - At most one pending requestAnimationFrame handle at any time
 *   (every schedule cancels the previous handle first).
 * - The drop timer never advances while paused; resuming continues
 *   from the remaining interval instead of restarting a full one.
 * - State transitions (pause/resume, take/release control, enter/exit
 *   AI mode) must update the shared state FIRST and only then
 *   reschedule the loop, so a frame never runs with stale flags.
 *
 * @module GameLoopManager
 */
export const GameLoopManager = (() => {
    /**
     * Creates a game loop manager
     * @param {Object} config - Configuration with game state and callbacks
     * @returns {Object} Game loop manager interface
     */
    function create(config) {
        // Loop/timing state is per-instance (was module-level, shared
        // across every create() call and able to leak between games).
        let gameLoopHandle = null;
        let lastTime = 0;    // 0 means "no valid previous frame timestamp"
        let dropCounter = 0;

        /**
         * Cancels the pending animation frame, if any.
         * After this call the manager owns no rAF handle.
         */
        function cancelLoop() {
            if (gameLoopHandle !== null) {
                cancelAnimationFrame(gameLoopHandle);
                gameLoopHandle = null;
            }
        }

        /**
         * Schedules the next frame, guaranteeing a single rAF handle.
         */
        function scheduleLoop() {
            cancelLoop();
            gameLoopHandle = requestAnimationFrame(update);
        }

        /**
         * Main game update function
         * @param {number} time - Current timestamp
         */
        function update(time = 0) {
            // This handle has now fired; we own no handle until we reschedule.
            gameLoopHandle = null;

            // Paused / game-over: stay stopped. An explicit resume/restart
            // (pause(false) / start()) is the only way the loop runs again,
            // so a frame can never advance the drop timer while paused.
            if (config.isGameOver() || config.isPaused()) return;

            const deltaTime = lastTime === 0 ? 0 : time - lastTime;
            lastTime = time;

            // In AI vs AI mode, AI controls the pieces, so we don't auto-drop unless player takes control
            if (!config.isAiVsAiMode() || config.isPlayerControl()) {
                dropCounter += deltaTime;
                if (dropCounter > config.getDropInterval()) {
                    config.movePieceDown();
                    dropCounter = 0;
                }
            }

            config.draw();
            scheduleLoop();
        }

        /**
         * Resets the game state
         */
        function reset() {
            config.resetState();
            lastTime = 0;
            dropCounter = 0;
        }

        /**
         * Starts the game loop
         * @param {Function} onStart - Callback when game starts
         * @param {Function} onReset - Callback to reset game state
         */
        function start(onStart, onReset) {
            onReset();
            config.onGameStart();

            lastTime = 0;
            dropCounter = 0;
            scheduleLoop();
            onStart();
        }

        /**
         * Pauses or resumes the game
         * @param {boolean} shouldPause - Whether to pause
         */
        function pause(shouldPause) {
            if (shouldPause) {
                // Freeze everything: no frame may run while paused, so the
                // drop timer cannot advance. dropCounter is preserved.
                cancelLoop();
                config.drawPauseOverlay();
            } else {
                // Resume from the REMAINING interval: keep dropCounter and
                // only rebase the frame timestamp so the paused duration
                // is not counted as elapsed drop time.
                lastTime = 0;
                scheduleLoop();
            }
        }

        /**
         * Stops the game loop
         */
        function stop() {
            cancelLoop();
        }

        /**
         * Resets drop counter (used when player takes control, so the first
         * auto-drop after a control switch happens after exactly one full
         * interval at the current level — never immediately).
         */
        function resetDropCounter() {
            dropCounter = 0;
            lastTime = 0;
        }

        /**
         * Whether the loop currently owns a pending animation frame.
         * Used by diagnostics/tests to detect duplicate or leaked loops.
         */
        function isRunning() {
            return gameLoopHandle !== null;
        }

        /**
         * Current accumulated drop time in ms (diagnostics/tests).
         */
        function getDropCounter() {
            return dropCounter;
        }

        return {
            reset,
            start,
            pause,
            stop,
            resetDropCounter,
            isRunning,
            getDropCounter
        };
    }

    return { create };
})();
