// ==============================================================================
// Message Queue & Worker Pool — desim WebAssembly Client Application
// ==============================================================================

(function () {
  'use strict';

  // 5-step neon color palette keyed by remaining work iterations (1..5)
  const WORK_COLORS = {
    1: { fill: '#10b981', stroke: '#34d399', glow: 'rgba(16, 185, 129, 0.55)', text: '#032219' },
    2: { fill: '#06b6d4', stroke: '#22d3ee', glow: 'rgba(6, 182, 212, 0.55)', text: '#031e24' },
    3: { fill: '#38bdf8', stroke: '#7dd3fc', glow: 'rgba(56, 189, 248, 0.55)', text: '#041c2c' },
    4: { fill: '#f59e0b', stroke: '#fbbf24', glow: 'rgba(245, 158, 11, 0.55)', text: '#241402' },
    5: { fill: '#ec4899', stroke: '#f472b6', glow: 'rgba(236, 72, 153, 0.55)', text: '#290517' },
  };

  // Layout constants (in grid cells)
  const HEADER_H = 30;
  const GAP_COLS = 1; // visual separator gutter between zones
  const WORKER_COLS = 2; // center worker slot width in cell units

  // State
  let state = null;
  let isRunning = false;
  let animFrameId = null;
  let lastFrameTime = 0;
  let targetFps = 5;
  let cellSize = 26;
  let isMouseDown = false;
  let lastInjectMs = 0;
  let dropFlashAlpha = 0;
  let hoveredInfo = null;

  // DOM Elements
  const loadingOverlay = document.getElementById('loading-overlay');
  const canvas = document.getElementById('queue-canvas');
  const ctx = canvas.getContext('2d');

  const btnPlay = document.getElementById('btn-play');
  const playText = document.getElementById('play-text');
  const iconPlay = btnPlay.querySelector('.icon-play');
  const iconPause = btnPlay.querySelector('.icon-pause');
  const btnStep = document.getElementById('btn-step');
  const btnBurst = document.getElementById('btn-burst');
  const btnReset = document.getElementById('btn-reset');

  const presetSelect = document.getElementById('preset-select');
  const policySelect = document.getElementById('policy-select');
  const workersSlider = document.getElementById('workers-slider');
  const workersLabel = document.getElementById('workers-label');
  const rateSlider = document.getElementById('rate-slider');
  const rateLabel = document.getElementById('rate-label');
  const speedSlider = document.getElementById('speed-slider');
  const speedLabel = document.getElementById('speed-label');

  // Stats
  const statTick = document.getElementById('stat-tick');
  const statQueue = document.getElementById('stat-queue');
  const statUtil = document.getElementById('stat-util');
  const statWait = document.getElementById('stat-wait');
  const statCompleted = document.getElementById('stat-completed');
  const statDropped = document.getElementById('stat-dropped');
  const statThroughput = document.getElementById('stat-throughput');
  const hoverInfoEl = document.getElementById('hover-info');
  const latencyInfoEl = document.getElementById('latency-info');

  // Inspector Drawer
  const btnToggleInspector = document.getElementById('btn-toggle-inspector');
  const btnCloseInspector = document.getElementById('btn-close-inspector');
  const inspectorDrawer = document.getElementById('inspector-drawer');
  const inspLObs = document.getElementById('insp-l-obs');
  const inspLPred = document.getElementById('insp-l-pred');
  const inspLambda = document.getElementById('insp-lambda');
  const inspMaxQ = document.getElementById('insp-max-q');
  const costStatsBody = document.getElementById('cost-stats-body');

  // ----------------------------------------------------------------------------
  // WebAssembly Bridge
  // ----------------------------------------------------------------------------
  function callWasm(fnName, ...args) {
    const fn = window[fnName];
    if (typeof fn !== 'function') return null;
    try {
      const raw = fn(...args);
      const parsed = JSON.parse(raw);
      if (!parsed.success) {
        console.error(`Wasm ${fnName} error:`, parsed.error);
        return null;
      }
      return parsed.state;
    } catch (err) {
      console.error(`Wasm ${fnName} exception:`, err);
      return null;
    }
  }

  async function initWasm() {
    const go = new Go();
    try {
      let result;
      if (WebAssembly.instantiateStreaming) {
        result = await WebAssembly.instantiateStreaming(fetch('main.wasm'), go.importObject);
      } else {
        const resp = await fetch('main.wasm');
        const bytes = await resp.arrayBuffer();
        result = await WebAssembly.instantiate(bytes, go.importObject);
      }
      go.run(result.instance);
      waitForWasmReady();
    } catch (err) {
      console.error('Failed to load WebAssembly binary:', err);
      loadingOverlay.innerHTML = `
        <div style="color: #ef4444; font-size: 1.1rem; font-weight: bold;">Failed to load WebAssembly module</div>
        <div style="color: #94a3b8; font-size: 0.85rem; margin-top: 8px;">${err.message}</div>
      `;
    }
  }

  function waitForWasmReady() {
    if (typeof window.queueLoadPreset === 'function') {
      onWasmReady();
    } else {
      setTimeout(waitForWasmReady, 40);
    }
  }

  function onWasmReady() {
    loadingOverlay.classList.add('hidden');
    setupEventListeners();
    loadPreset(presetSelect.value);
  }

  function applyState(next) {
    if (!next) return;
    state = next;
    if (state.droppedThisTick > 0) {
      dropFlashAlpha = 1.0;
    } else if (dropFlashAlpha > 0) {
      dropFlashAlpha = Math.max(0, dropFlashAlpha - 0.25);
    }
    syncControlsFromState();
    updateMetrics();
    draw();
  }

  function syncControlsFromState() {
    if (!state) return;
    workersSlider.value = String(state.numWorkers);
    workersLabel.textContent = String(state.numWorkers);
    rateSlider.value = state.arrivalRate.toFixed(1);
    rateLabel.textContent = `${state.arrivalRate.toFixed(1)}/t`;
    policySelect.value = state.policy;
  }

  function loadPreset(name) {
    stopSimulation();
    dropFlashAlpha = 0;
    const next = callWasm('queueLoadPreset', name);
    if (next) {
      state = next;
      resizeCanvas();
      applyState(next);
    }
  }

  // ----------------------------------------------------------------------------
  // Canvas Geometry & Coordinate Mapping
  // ----------------------------------------------------------------------------
  function getGeometry() {
    const rows = state ? state.rows : 12;
    const qCols = state ? state.queueCols : 12;
    const dCols = state ? state.doneCols : 14;
    const totalCols = qCols + GAP_COLS + WORKER_COLS + GAP_COLS + dCols;

    const qX = 0;
    const wX = (qCols + GAP_COLS) * cellSize;
    const dX = (qCols + GAP_COLS + WORKER_COLS + GAP_COLS) * cellSize;

    return {
      rows,
      qCols,
      dCols,
      totalCols,
      qX,
      wX,
      dX,
      qWidth: qCols * cellSize,
      wWidth: WORKER_COLS * cellSize,
      dWidth: dCols * cellSize,
      totalWidth: totalCols * cellSize,
      gridHeight: rows * cellSize,
      totalHeight: HEADER_H + rows * cellSize,
    };
  }

  function resizeCanvas() {
    const rows = state ? state.rows : 12;
    const qCols = state ? state.queueCols : 12;
    const dCols = state ? state.doneCols : 14;
    const totalCols = qCols + GAP_COLS + WORKER_COLS + GAP_COLS + dCols;

    const maxWidth = Math.min(window.innerWidth - 96, 1140);
    cellSize = Math.floor(maxWidth / totalCols);
    if (cellSize < 16) cellSize = 16;
    if (cellSize > 34) cellSize = 34;

    const g = getGeometry();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = g.totalWidth * dpr;
    canvas.height = g.totalHeight * dpr;
    canvas.style.width = `${g.totalWidth}px`;
    canvas.style.height = `${g.totalHeight}px`;

    ctx.resetTransform?.();
    ctx.scale(dpr, dpr);
    draw();
  }

  // Map queue index (0 = head of queue, next to be pulled) to (row, col)
  // filling from rightmost column (qCols - 1) leftward so head sits next to workers.
  function queueIndexToGrid(idx, rows, qCols) {
    const colFromRight = Math.floor(idx / rows);
    const col = qCols - 1 - colFromRight;
    const row = idx % rows;
    return { row, col };
  }

  function gridToQueueIndex(row, col, rows, qCols) {
    const colFromRight = qCols - 1 - col;
    return colFromRight * rows + row;
  }

  // ----------------------------------------------------------------------------
  // Rendering
  // ----------------------------------------------------------------------------
  function drawRoundedRect(x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
  }

  function draw() {
    if (!state) return;
    const g = getGeometry();

    // Clear canvas background
    ctx.fillStyle = '#0a0e17';
    ctx.fillRect(0, 0, g.totalWidth, g.totalHeight);

    // Top zone header band
    ctx.fillStyle = '#0f1624';
    ctx.fillRect(0, 0, g.totalWidth, HEADER_H);
    ctx.strokeStyle = '#1d2940';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, HEADER_H - 0.5);
    ctx.lineTo(g.totalWidth, HEADER_H - 0.5);
    ctx.stroke();

    ctx.font = `700 ${Math.max(10, Math.floor(cellSize * 0.42))}px "JetBrains Mono", monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const policyTag = state.policy.toUpperCase();
    ctx.fillStyle = '#7dd3fc';
    ctx.fillText(`QUEUE BUFFER (${policyTag})`, g.qX + g.qWidth / 2, HEADER_H / 2);
    ctx.fillStyle = '#a78bfa';
    ctx.fillText('WORKERS', g.wX + g.wWidth / 2, HEADER_H / 2);
    ctx.fillStyle = '#34d399';
    ctx.fillText('COMPLETED STREAM', g.dX + g.dWidth / 2, HEADER_H / 2);

    // Draw subtle grid lines for Left Queue Zone and Right Completed Zone
    drawSubGrid(g.qX, HEADER_H, g.qCols, g.rows);
    drawSubGrid(g.dX, HEADER_H, g.dCols, g.rows);

    // Draw flow gutters with subtle directional chevrons
    drawGutter(g.qX + g.qWidth, HEADER_H, GAP_COLS * cellSize, g.gridHeight, g.rows);
    drawGutter(g.wX + g.wWidth, HEADER_H, GAP_COLS * cellSize, g.gridHeight, g.rows);

    // Draw Left Queue Zone messages
    const pad = Math.max(2, Math.floor(cellSize * 0.1));
    const cellInner = cellSize - pad * 2;
    const fontSize = Math.max(10, Math.floor(cellSize * 0.48));

    for (let i = 0; i < state.queue.length; i++) {
      const msg = state.queue[i];
      const { row, col } = queueIndexToGrid(i, g.rows, g.qCols);
      if (col < 0) break;
      const x = g.qX + col * cellSize + pad;
      const y = HEADER_H + row * cellSize + pad;
      drawMessageCell(x, y, cellInner, cellInner, msg.work, msg.remaining, 1.0, fontSize);
    }

    // Highlight head-of-queue boundary subtly
    ctx.strokeStyle = 'rgba(0, 212, 255, 0.28)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(g.qX + g.qWidth - 0.5, HEADER_H);
    ctx.lineTo(g.qX + g.qWidth - 0.5, g.totalHeight);
    ctx.stroke();

    // Red flash on left boundary when messages are dropped due to full queue
    if (dropFlashAlpha > 0) {
      ctx.save();
      ctx.fillStyle = `rgba(239, 68, 68, ${0.28 * dropFlashAlpha})`;
      ctx.fillRect(g.qX, HEADER_H, Math.max(8, cellSize * 0.45), g.gridHeight);
      ctx.strokeStyle = `rgba(239, 68, 68, ${0.9 * dropFlashAlpha})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(g.qX + 1.5, HEADER_H);
      ctx.lineTo(g.qX + 1.5, g.totalHeight);
      ctx.stroke();
      ctx.restore();
    }

    // Draw Center Worker Slots
    for (let row = 0; row < g.rows; row++) {
      const w = state.workers[row];
      const x = g.wX + pad;
      const y = HEADER_H + row * cellSize + pad;
      const width = g.wWidth - pad * 2;
      const height = cellInner;

      if (!w || (!w.active && !w.busy)) {
        // Inactive row slot
        ctx.fillStyle = '#0c121e';
        ctx.strokeStyle = '#151e30';
        ctx.lineWidth = 1;
        drawRoundedRect(x, y, width, height, 4);
        ctx.fill();
        ctx.stroke();
        continue;
      }

      if (w.busy && w.current) {
        const rem = Math.max(1, Math.min(5, w.current.remaining));
        const alpha = w.paused ? 0.45 : 1.0;
        drawMessageCell(x, y, width, height, w.current.work, rem, alpha, fontSize, true);

        // Progress bar at bottom of worker cell showing remaining/work
        const frac = w.current.remaining / Math.max(1, w.current.work);
        ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
        ctx.fillRect(x + 3, y + height - 4, width - 6, 2.5);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(x + 3, y + height - 4, (width - 6) * frac, 2.5);
      } else {
        // Idle active worker
        ctx.fillStyle = w.paused ? 'rgba(245, 158, 11, 0.10)' : '#121b2d';
        ctx.strokeStyle = w.paused ? '#f59e0b' : '#2a3a58';
        ctx.lineWidth = 1.25;
        if (w.paused) ctx.setLineDash([4, 3]);
        drawRoundedRect(x, y, width, height, 4);
        ctx.fill();
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.fillStyle = w.paused ? '#fbbf24' : '#64748b';
        ctx.font = `600 ${Math.max(9, Math.floor(cellSize * 0.38))}px "JetBrains Mono", monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(w.paused ? 'PAUSED' : `W${row + 1}`, x + width / 2, y + height / 2);
      }

      // If paused while holding an in-flight message, overlay dashed amber frame + pause badge
      if (w.paused && w.busy) {
        ctx.save();
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 2;
        ctx.setLineDash([4, 3]);
        drawRoundedRect(x, y, width, height, 4);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#fbbf24';
        ctx.font = `700 ${Math.max(9, Math.floor(cellSize * 0.38))}px "JetBrains Mono", monospace`;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'top';
        ctx.fillText('‖', x + width - 4, y + 2);
        ctx.restore();
      }
    }

    // Draw Right Completed Stream (drifting rightward, fading smoothly)
    for (let i = 0; i < state.doneStream.length; i++) {
      const cell = state.doneStream[i];
      const progress = cell.col / Math.max(1, g.dCols - 1);
      const alpha = Math.max(0.12, 1.0 - progress * 0.85);
      const x = g.dX + cell.col * cellSize + pad;
      const y = HEADER_H + cell.row * cellSize + pad;
      drawMessageCell(x, y, cellInner, cellInner, cell.work, cell.work, alpha, fontSize, false, true);
    }
  }

  function drawSubGrid(offsetX, offsetY, cols, rows) {
    ctx.strokeStyle = '#161f30';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let c = 0; c <= cols; c++) {
      const x = offsetX + c * cellSize + 0.5;
      ctx.moveTo(x, offsetY);
      ctx.lineTo(x, offsetY + rows * cellSize);
    }
    for (let r = 0; r <= rows; r++) {
      const y = offsetY + r * cellSize + 0.5;
      ctx.moveTo(offsetX, y);
      ctx.lineTo(offsetX + cols * cellSize, y);
    }
    ctx.stroke();
  }

  function drawGutter(x, y, width, height, rows) {
    ctx.fillStyle = '#0c111d';
    ctx.fillRect(x, y, width, height);

    ctx.fillStyle = 'rgba(139, 155, 180, 0.25)';
    ctx.font = `600 ${Math.max(10, Math.floor(cellSize * 0.42))}px "JetBrains Mono", monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let r = 0; r < rows; r++) {
      if (state && state.workers[r] && state.workers[r].active) {
        ctx.fillText('›', x + width / 2, y + r * cellSize + cellSize / 2);
      }
    }
  }

  function drawMessageCell(x, y, w, h, origWork, displayNum, alpha, fontSize, isWorker = false, isDone = false) {
    const colorKey = Math.max(1, Math.min(5, isDone ? origWork : displayNum));
    const palette = WORK_COLORS[colorKey] || WORK_COLORS[3];

    ctx.save();
    ctx.globalAlpha = alpha;
    if (alpha > 0.35) {
      ctx.shadowColor = palette.glow;
      ctx.shadowBlur = isWorker ? 11 : 6;
    }

    ctx.fillStyle = palette.fill;
    drawRoundedRect(x, y, w, h, 4);
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.strokeStyle = palette.stroke;
    ctx.lineWidth = isWorker ? 1.5 : 1;
    ctx.stroke();

    // Draw digit label (remaining ticks for queue/worker, original work cost for done stream)
    if (cellSize >= 18 && alpha > 0.25) {
      ctx.fillStyle = palette.text;
      ctx.font = `700 ${fontSize}px "JetBrains Mono", monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const label = isWorker ? `${displayNum}/${origWork}` : String(displayNum);
      ctx.fillText(label, x + w / 2, y + h / 2 + (isWorker ? -1 : 0.5));
    }

    ctx.restore();
  }

  // ----------------------------------------------------------------------------
  // Metrics & Inspector Rendering
  // ----------------------------------------------------------------------------
  function updateMetrics() {
    if (!state) return;
    statTick.textContent = String(state.tick);
    statQueue.textContent = `${state.queueLen} / ${state.queueCapacity}`;
    statUtil.textContent = `${(state.utilization * 100).toFixed(1)}%`;
    statWait.textContent = `${state.avgWait.toFixed(2)} t`;
    statCompleted.textContent = String(state.completed);
    statDropped.textContent = String(state.dropped);
    statDropped.classList.toggle('has-drops', state.dropped > 0);
    statThroughput.textContent = `${state.throughput.toFixed(2)} /t`;
    latencyInfoEl.textContent = `Step latency: ${state.stepLatencyMs.toFixed(2)} ms`;

    // Inspector Drawer metrics
    inspLObs.textContent = state.avgQueueLen.toFixed(2);
    inspLPred.textContent = state.littlesLawL.toFixed(2);
    inspLambda.textContent = `${state.effectiveLambda.toFixed(2)} /t`;
    inspMaxQ.textContent = `${state.maxQueueLen} / ${state.queueCapacity}`;

    if (Array.isArray(state.costStats)) {
      let maxWait = 0.01;
      for (const cs of state.costStats) {
        if (cs.avgWait > maxWait) maxWait = cs.avgWait;
      }
      costStatsBody.innerHTML = state.costStats.map((cs) => {
        const pal = WORK_COLORS[cs.work] || WORK_COLORS[3];
        const pct = Math.min(100, (cs.avgWait / maxWait) * 100);
        return `
          <tr>
            <td><span class="swatch swatch-${cs.work}" style="vertical-align:middle;margin-right:6px;"></span>${cs.work}t</td>
            <td>${cs.started}</td>
            <td>${cs.completed}</td>
            <td>${cs.avgWait.toFixed(2)} t</td>
            <td>
              <div class="wait-bar-bg">
                <div class="wait-bar-fill" style="width:${pct.toFixed(1)}%;background:${pal.fill};"></div>
              </div>
            </td>
          </tr>
        `;
      }).join('');
    }
  }

  // ----------------------------------------------------------------------------
  // Playback Loop
  // ----------------------------------------------------------------------------
  function stepOnce() {
    const next = callWasm('queueStep');
    if (next) applyState(next);
  }

  function startSimulation() {
    if (isRunning) return;
    isRunning = true;
    btnPlay.classList.add('active');
    playText.textContent = 'Pause';
    iconPlay.classList.add('hidden');
    iconPause.classList.remove('hidden');
    lastFrameTime = performance.now();
    animFrameId = requestAnimationFrame(loop);
  }

  function stopSimulation() {
    if (!isRunning) return;
    isRunning = false;
    if (animFrameId) {
      cancelAnimationFrame(animFrameId);
      animFrameId = null;
    }
    btnPlay.classList.remove('active');
    playText.textContent = 'Start';
    iconPlay.classList.remove('hidden');
    iconPause.classList.add('hidden');
  }

  function loop(now) {
    if (!isRunning) return;
    const interval = 1000 / targetFps;
    if (now - lastFrameTime >= interval) {
      lastFrameTime = now - ((now - lastFrameTime) % interval);
      stepOnce();
    }
    animFrameId = requestAnimationFrame(loop);
  }

  // ----------------------------------------------------------------------------
  // Canvas Hit Testing & Interactivity
  // ----------------------------------------------------------------------------
  function hitTest(evt) {
    if (!state) return null;
    const rect = canvas.getBoundingClientRect();
    const x = evt.clientX - rect.left;
    const y = evt.clientY - rect.top;
    if (y < HEADER_H) return null;

    const g = getGeometry();
    const row = Math.floor((y - HEADER_H) / cellSize);
    if (row < 0 || row >= g.rows) return null;

    if (x >= g.qX && x < g.qX + g.qWidth) {
      const col = Math.floor((x - g.qX) / cellSize);
      return { zone: 'queue', row, col };
    }
    if (x >= g.wX && x < g.wX + g.wWidth) {
      return { zone: 'worker', row };
    }
    if (x >= g.dX && x < g.dX + g.dWidth) {
      const col = Math.floor((x - g.dX) / cellSize);
      return { zone: 'done', row, col };
    }
    return null;
  }

  function updateHoverText(hit) {
    if (!hit || !state) {
      hoverInfoEl.textContent = 'Hover a cell to inspect • Click queue to inject • Click worker to pause/resume';
      return;
    }
    const g = getGeometry();
    if (hit.zone === 'queue') {
      const idx = gridToQueueIndex(hit.row, hit.col, g.rows, g.qCols);
      const msg = state.queue[idx];
      if (msg) {
        const waited = Math.max(0, state.tick - msg.enqueuedAt);
        hoverInfoEl.textContent = `Queue #${idx + 1}: Msg #${msg.id} • Cost ${msg.work}t • Waited ${waited.toFixed(0)}t — click to inject new msg`;
      } else {
        hoverInfoEl.textContent = `Queue Zone (Row ${hit.row + 1}, Col ${hit.col + 1}) — click or drag to inject messages`;
      }
    } else if (hit.zone === 'worker') {
      const w = state.workers[hit.row];
      if (!w || !w.active) {
        hoverInfoEl.textContent = `Worker Slot W${hit.row + 1}: Inactive (increase Workers slider to enable)`;
      } else if (w.busy && w.current) {
        const status = w.paused ? 'PAUSED' : 'BUSY';
        hoverInfoEl.textContent = `Worker W${hit.row + 1} [${status}]: Msg #${w.current.id} (${w.current.remaining}/${w.current.work}t left) • Done=${w.completed} — click to ${w.paused ? 'resume' : 'pause'}`;
      } else {
        const status = w.paused ? 'PAUSED' : 'IDLE';
        hoverInfoEl.textContent = `Worker W${hit.row + 1} [${status}] • Done=${w.completed} — click to ${w.paused ? 'resume' : 'pause'}`;
      }
    } else if (hit.zone === 'done') {
      const cell = state.doneStream.find((c) => c.row === hit.row && c.col === hit.col);
      if (cell) {
        hoverInfoEl.textContent = `Completed: Msg #${cell.id} (Cost ${cell.work}t, finished on Worker W${cell.row + 1})`;
      } else {
        hoverInfoEl.textContent = `Completed Stream (Worker W${hit.row + 1}, ${hit.col + 1}t ago)`;
      }
    }
  }

  // ----------------------------------------------------------------------------
  // Event Listeners
  // ----------------------------------------------------------------------------
  function setupEventListeners() {
    btnPlay.addEventListener('click', () => {
      if (isRunning) stopSimulation();
      else startSimulation();
    });

    btnStep.addEventListener('click', () => {
      stopSimulation();
      stepOnce();
    });

    btnBurst.addEventListener('click', () => {
      const next = callWasm('queueBurst', 20, 0);
      if (next) applyState(next);
    });

    btnReset.addEventListener('click', () => {
      loadPreset(presetSelect.value);
    });

    presetSelect.addEventListener('change', () => {
      loadPreset(presetSelect.value);
    });

    policySelect.addEventListener('change', () => {
      const next = callWasm('queueSetPolicy', policySelect.value);
      if (next) applyState(next);
    });

    workersSlider.addEventListener('input', () => {
      const n = parseInt(workersSlider.value, 10);
      workersLabel.textContent = String(n);
      const next = callWasm('queueSetWorkers', n);
      if (next) applyState(next);
    });

    rateSlider.addEventListener('input', () => {
      const r = parseFloat(rateSlider.value);
      rateLabel.textContent = `${r.toFixed(1)}/t`;
      const next = callWasm('queueSetArrivalRate', r);
      if (next) applyState(next);
    });

    speedSlider.addEventListener('input', () => {
      targetFps = parseInt(speedSlider.value, 10);
      speedLabel.textContent = `${targetFps} FPS`;
    });

    // Inspector Drawer
    btnToggleInspector.addEventListener('click', () => {
      inspectorDrawer.classList.toggle('hidden');
    });
    btnCloseInspector.addEventListener('click', () => {
      inspectorDrawer.classList.add('hidden');
    });

    // Canvas mouse interactivity
    canvas.addEventListener('mousedown', (evt) => {
      const hit = hitTest(evt);
      if (!hit) return;
      isMouseDown = true;
      if (hit.zone === 'queue') {
        lastInjectMs = performance.now();
        const next = callWasm('queueInject', 0);
        if (next) applyState(next);
      } else if (hit.zone === 'worker') {
        const w = state.workers[hit.row];
        if (w && w.active) {
          const next = callWasm('queueToggleWorker', hit.row);
          if (next) applyState(next);
        }
      }
      updateHoverText(hit);
    });

    canvas.addEventListener('mousemove', (evt) => {
      const hit = hitTest(evt);
      hoveredInfo = hit;
      updateHoverText(hit);
      if (isMouseDown && hit && hit.zone === 'queue') {
        const now = performance.now();
        if (now - lastInjectMs >= 70) {
          lastInjectMs = now;
          const next = callWasm('queueInject', 0);
          if (next) applyState(next);
        }
      }
    });

    window.addEventListener('mouseup', () => {
      isMouseDown = false;
    });

    canvas.addEventListener('mouseleave', () => {
      hoveredInfo = null;
      updateHoverText(null);
    });

    // Keyboard shortcuts matching Game of Life
    window.addEventListener('keydown', (evt) => {
      if (evt.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(evt.target.tagName)) return;
      if (evt.code === 'Space') {
        evt.preventDefault();
        if (isRunning) stopSimulation();
        else startSimulation();
      } else if (evt.key === 's' || evt.key === 'S') {
        stopSimulation();
        stepOnce();
      } else if (evt.key === 'b' || evt.key === 'B') {
        const next = callWasm('queueBurst', 20, 0);
        if (next) applyState(next);
      } else if (evt.key === 'c' || evt.key === 'C') {
        loadPreset(presetSelect.value);
      } else if (evt.key === 'Escape') {
        inspectorDrawer.classList.add('hidden');
      }
    });

    window.addEventListener('resize', resizeCanvas);
  }

  // Boot
  initWasm();
})();
