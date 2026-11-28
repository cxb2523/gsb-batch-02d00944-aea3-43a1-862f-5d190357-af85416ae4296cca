let board = [
    ["", "", ""],
    ["", "", ""],
    ["", "", ""]
];
let currentPlayer = "X";
let gameActive = true;

// Win state kept alive so the win line can be re-measured on viewport changes
let winCells = null;   // winning cell indexes while a win is on screen, otherwise null
let winPlayer = null;  // player whose win line / particles are displayed

// Single-instance particle lifecycle
let particleContainer = null; // the only active .particles element
let particleTimer = null;     // removal timer for that container
let particleGeneration = 0;   // bumped on every burst/reset so stale timers can't remove new bursts

// Pending win-line measurement frames (cancelled on reset / resize takeover)
let winLineFrame1 = null;
let winLineFrame2 = null;
let resizeFrame = null;

const statusDisplay = document.getElementById("status");
const boardEl = document.getElementById("board");
const cells = document.querySelectorAll(".cell");
const resetButton = document.getElementById("reset");
const themeToggle = document.getElementById("theme-toggle");
const xColorPicker = document.getElementById("x-color");
const oColorPicker = document.getElementById("o-color");
const winLine = document.getElementById("win-line");
const moveSound = document.getElementById("move-sound");
const winSound = document.getElementById("win-sound");
const drawSound = document.getElementById("draw-sound");
const startSound = document.getElementById("start-sound");

// Preload audio
[moveSound, winSound, drawSound, startSound].forEach(audio => {
    if (audio) audio.load();
});

// Single-instance sound playback: stop any in-progress playback of this sound
// and restart from the beginning, so rapid clicks can never stack instances.
function playSoundSingle(audio) {
    if (!audio) return;
    try {
        audio.pause();
        audio.currentTime = 0;
    } catch (err) {
        // Some engines throw when seeking before metadata is loaded; play() still works.
    }
    audio.play().catch(() => {});
}

// Fully stop a sound so it cannot keep playing over a different game event.
function stopSound(audio) {
    if (!audio) return;
    try {
        audio.pause();
        audio.currentTime = 0;
    } catch (err) {
        // Ignore seek errors on media that has not loaded yet.
    }
}

function playerColor(player) {
    return player === "X" ? xColorPicker.value : oColorPicker.value;
}

// Sync custom player colors with CSS custom properties
function updateColors() {
    document.documentElement.style.setProperty("--x-color", xColorPicker.value);
    document.documentElement.style.setProperty("--o-color", oColorPicker.value);
    // Keep a win line already on screen in sync with the new color as well.
    if (winPlayer && !gameActive) {
        winLine.style.backgroundColor = playerColor(winPlayer);
    }
}
xColorPicker.addEventListener("input", updateColors);
oColorPicker.addEventListener("input", updateColors);
updateColors();

// Theme toggle with localStorage persistence
const savedTheme = localStorage.getItem("theme");
if (savedTheme === "dark") {
    document.body.classList.add("dark");
    themeToggle.textContent = "Light Mode";
}

themeToggle.addEventListener("click", () => {
    document.body.classList.toggle("dark");
    const isDark = document.body.classList.contains("dark");
    themeToggle.textContent = isDark ? "Light Mode" : "Dark Mode";
    localStorage.setItem("theme", isDark ? "dark" : "light");
});

// Cell interaction (click and keyboard)
cells.forEach(cell => {
    cell.addEventListener("click", handleCellClick);
    cell.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleCellClick(e);
        }
    });
});

resetButton.addEventListener("click", resetGame);

// Unlock audio on first user interaction
document.addEventListener("click", () => {
    [moveSound, winSound, drawSound, startSound].forEach(audio => {
        if (audio) audio.muted = false;
    });
}, { once: true });

function handleCellClick(e) {
    const cell = e.currentTarget;
    const index = parseInt(cell.getAttribute("data-index"), 10);
    const row = Math.floor(index / 3);
    const col = index % 3;

    if (board[row][col] !== "" || !gameActive) return;

    board[row][col] = currentPlayer;
    cell.textContent = currentPlayer;
    cell.classList.add(currentPlayer.toLowerCase());
    cell.setAttribute("aria-label", `Cell ${index + 1}, Player ${currentPlayer}`);
    playSoundSingle(moveSound);

    const winningCells = checkWin();
    if (winningCells) {
        statusDisplay.textContent = `Player ${currentPlayer} Wins!`;
        statusDisplay.classList.add("win");
        gameActive = false;
        winCells = winningCells;
        winPlayer = currentPlayer;
        drawWinLine(winningCells);
        createParticles();
        // Win fanfare must not overlap the move click sound.
        stopSound(moveSound);
        playSoundSingle(winSound);
        return;
    }

    if (checkDraw()) {
        statusDisplay.textContent = "It's a Draw!";
        gameActive = false;
        // Draw sound must not overlap the move click sound.
        stopSound(moveSound);
        playSoundSingle(drawSound);
        return;
    }

    currentPlayer = currentPlayer === "X" ? "O" : "X";
    statusDisplay.textContent = `Player ${currentPlayer}'s Turn`;
}

function checkWin() {
    for (let i = 0; i < 3; i++) {
        if (board[i][0] === currentPlayer && board[i][1] === currentPlayer && board[i][2] === currentPlayer) {
            return [i * 3, i * 3 + 1, i * 3 + 2];
        }
    }

    for (let i = 0; i < 3; i++) {
        if (board[0][i] === currentPlayer && board[1][i] === currentPlayer && board[2][i] === currentPlayer) {
            return [i, i + 3, i + 6];
        }
    }

    if (board[0][0] === currentPlayer && board[1][1] === currentPlayer && board[2][2] === currentPlayer) {
        return [0, 4, 8];
    }
    if (board[0][2] === currentPlayer && board[1][1] === currentPlayer && board[2][0] === currentPlayer) {
        return [2, 4, 6];
    }

    return null;
}

function checkDraw() {
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            if (board[i][j] === "") return false;
        }
    }
    return true;
}

function cancelWinLineFrames() {
    if (winLineFrame1 !== null) {
        cancelAnimationFrame(winLineFrame1);
        winLineFrame1 = null;
    }
    if (winLineFrame2 !== null) {
        cancelAnimationFrame(winLineFrame2);
        winLineFrame2 = null;
    }
}

// Measure the board *after* layout has settled. With animate=true the line
// starts at width 0 and grows; with animate=false (viewport re-measurement)
// it is placed at its final geometry directly.
function drawWinLine(lineCells, { animate = true } = {}) {
    cancelWinLineFrames();

    const boardComputed = getComputedStyle(boardEl);
    // #board uses border-box, so getComputedStyle().width is the full outer
    // width. Subtract border and padding to reach the grid content width.
    const outerWidth = parseFloat(boardComputed.width);
    const borderX = (parseFloat(boardComputed.borderLeftWidth) || 0) + (parseFloat(boardComputed.borderRightWidth) || 0);
    const gap = parseFloat(boardComputed.rowGap) || parseFloat(boardComputed.gap) || 8;
    const paddingLeft = parseFloat(boardComputed.paddingLeft) || 0;
    const paddingTop = parseFloat(boardComputed.paddingTop) || 0;
    const paddingX = paddingLeft + (parseFloat(boardComputed.paddingRight) || 0);
    const paddingY = paddingTop + (parseFloat(boardComputed.paddingBottom) || 0);
    const cellSize = (outerWidth - borderX - paddingX - 2 * gap) / 3;

    // CSS left/top on the absolutely-positioned line resolve against the
    // board's PADDING box, so cell centers are expressed in padding-box
    // coordinates (content box starts at the padding offset, no border term).
    const cellCenter = (index) => {
        const row = Math.floor(index / 3);
        const col = index % 3;
        return {
            x: paddingLeft + col * (cellSize + gap) + cellSize / 2,
            y: paddingTop + row * (cellSize + gap) + cellSize / 2,
        };
    };

    const first = lineCells[0];
    const last = lineCells[lineCells.length - 1];
    const start = cellCenter(first);
    const end = cellCenter(last);

    const thickness = 8;
    const half = thickness / 2;
    const height = thickness;
    const width = Math.sqrt((end.x - start.x) ** 2 + (end.y - start.y) ** 2);
    const rotate = Math.atan2(end.y - start.y, end.x - start.x) * (180 / Math.PI);
    // transform-origin is "0 50%": the element rotates around its LEFT-EDGE
    // midpoint, which renders at (left, top + height/2). Pin that anchor to
    // the first cell center. Only top carries the half-thickness offset; after
    // rotation it becomes the perpendicular centering offset at every angle,
    // so left must equal the center x with no extra shift.
    const startX = start.x;
    const startY = start.y - half;

    // Color comes straight from the winning player's current custom color,
    // so a new win always uses the latest picker value (in any theme).
    winLine.classList.remove("x", "o");
    winLine.classList.add(winPlayer.toLowerCase());
    winLine.style.backgroundColor = playerColor(winPlayer);
    winLine.style.height = `${height}px`;
    winLine.style.left = `${startX}px`;
    winLine.style.top = `${startY}px`;
    winLine.style.transform = `rotate(${rotate}deg)`;

    if (!animate) {
        winLine.style.width = `${width}px`;
        return;
    }

    winLine.style.width = "0";
    // Two frames: wait for the width-0 reset to be committed before growing,
    // guaranteeing measurement and animation run on a stable layout.
    winLineFrame1 = requestAnimationFrame(() => {
        winLineFrame1 = null;
        winLineFrame2 = requestAnimationFrame(() => {
            winLineFrame2 = null;
            winLine.style.width = `${width}px`;
        });
    });
}

function clearWinLine() {
    cancelWinLineFrames();
    winLine.style.width = "0";
    winLine.style.left = "";
    winLine.style.top = "";
    winLine.style.height = "";
    winLine.style.transform = "";
    winLine.style.backgroundColor = "";
    winLine.classList.remove("x", "o");
}

// Re-measure on every viewport change (window resize, mobile orientation
// switch), but only while a win is displayed. rAF coalesces bursty events.
function handleViewportChange() {
    if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
        resizeFrame = null;
        if (!gameActive && winCells) {
            // Take over from any pending first-draw frames so they cannot
            // overwrite the freshly measured geometry with stale numbers.
            cancelWinLineFrames();
            drawWinLine(winCells, { animate: false });
        }
    });
}
window.addEventListener("resize", handleViewportChange);
window.addEventListener("orientationchange", handleViewportChange);

// Remove the single particle container and invalidate any pending removal
// timer, so an old timer can never delete a newer burst.
function clearParticles() {
    particleGeneration++;
    if (particleTimer !== null) {
        clearTimeout(particleTimer);
        particleTimer = null;
    }
    if (particleContainer) {
        particleContainer.remove();
        particleContainer = null;
    }
    // Defensive sweep in case any stray container ever exists.
    document.querySelectorAll(".particles").forEach(el => el.remove());
}

function createParticles() {
    // At most one particle container at any moment: reset the previous burst
    // (and its timer) before creating the new one.
    clearParticles();
    const generation = particleGeneration;
    const container = document.querySelector(".container");
    const burst = document.createElement("div");
    burst.className = "particles";
    container.appendChild(burst);
    particleContainer = burst;

    const particleCount = 24;
    const color = playerColor(winPlayer);

    for (let i = 0; i < particleCount; i++) {
        const particle = document.createElement("div");
        particle.className = "particle";
        particle.style.background = color;
        const angle = Math.random() * 360;
        const distance = Math.random() * 90 + 40;
        particle.style.setProperty("--x", `${Math.cos(angle * Math.PI / 180) * distance}px`);
        particle.style.setProperty("--y", `${Math.sin(angle * Math.PI / 180) * distance}px`);
        particle.style.animationDelay = `${Math.random() * 0.3}s`;
        burst.appendChild(particle);
    }

    particleTimer = setTimeout(() => {
        particleTimer = null;
        // Only the current generation may remove the current container;
        // a stale timer from an older burst bails out.
        if (generation !== particleGeneration || particleContainer !== burst) {
            return;
        }
        burst.remove();
        if (particleContainer === burst) particleContainer = null;
    }, 1200);
}

function resetGame() {
    board = [
        ["", "", ""],
        ["", "", ""],
        ["", "", ""]
    ];
    currentPlayer = "X";
    gameActive = true;
    winCells = null;
    winPlayer = null;
    statusDisplay.textContent = `Player ${currentPlayer}'s Turn`;
    statusDisplay.classList.remove("win");
    cells.forEach((cell, idx) => {
        cell.textContent = "";
        cell.classList.remove("x", "o");
        cell.setAttribute("aria-label", `Cell ${idx + 1}, Empty`);
    });
    clearWinLine();
    clearParticles();
    playSoundSingle(startSound);
}
