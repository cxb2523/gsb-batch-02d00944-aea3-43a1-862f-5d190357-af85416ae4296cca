/**
 * @file gaze_calibration_session_coordinator.js
 * End-to-End Gaze Calibration Session Orchestrator for NeuroMirror.
 *
 * Wires the calibration manifest contract, the polynomial calibration optimizer,
 * and the gaze dropout circuit breaker into one business chain:
 *
 *   raw calibration manifest -> validate/sanitize -> fit pupil->screen polynomial
 *   raw per-frame gaze sample -> dropout/low-confidence gating -> screen pixel map
 *
 * The coordinator owns session state, so re-calibration always clears the previous
 * fit coefficients, circuit-breaker velocity/extrapolation memory, and all
 * session-scoped metrics. Online frames never throw: before a successful
 * calibration every frame is reported as not-ready.
 */

import { validateAndSanitizeCalibrationManifest } from './calibration_matrix_contract.js';
import { GazeCalibrationOptimizer } from './gaze_calibration_optimizer.js';
import {
  CircuitState,
  FallbackStrategy,
  GazeDropoutCircuitBreaker,
} from './gaze_dropout_circuit_breaker.js';

/**
 * Session lifecycle states surfaced by {@link GazeCalibrationSessionCoordinator#getSessionStatus}.
 */
export const SessionStatus = Object.freeze({
  UNCALIBRATED: 'UNCALIBRATED',
  CALIBRATED: 'CALIBRATED',
  INVALID_MANIFEST: 'INVALID_MANIFEST',
  FIT_FAILED: 'FIT_FAILED',
});

/**
 * Lineage of the pupil coordinate behind an online prediction.
 * MEASURED = direct sensor pass-through; BLENDED = half-open canary blend;
 * EXTRAPOLATED = dead-reckoning estimate; NONE = no usable coordinate.
 */
export const FrameSource = Object.freeze({
  MEASURED: 'MEASURED',
  BLENDED: 'BLENDED',
  EXTRAPOLATED: 'EXTRAPOLATED',
  NONE: 'NONE',
});

/** Minimum observations required by the 2nd-order polynomial normal equations. */
const MIN_FIT_POINTS = 6;

const STATE_SEVERITY = Object.freeze({
  [CircuitState.CLOSED]: 0,
  [CircuitState.HALF_OPEN]: 1,
  [CircuitState.OPEN]: 2,
});

function moreSevereState(a, b) {
  return (STATE_SEVERITY[a] ?? 0) >= (STATE_SEVERITY[b] ?? 0) ? a : b;
}

function clampToRange(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export class GazeCalibrationSessionCoordinator {
  /**
   * @param {object} [options]
   * @param {object} [options.optimizerOptions] - Forwarded to the GazeCalibrationOptimizer constructor.
   * @param {GazeCalibrationOptimizer} [options.optimizer] - Pre-built optimizer (useful for tests).
   * @param {object} [options.circuitBreakerOptions] - Forwarded to the GazeDropoutCircuitBreaker constructor.
   * @param {GazeDropoutCircuitBreaker} [options.circuitBreaker] - Pre-built circuit breaker.
   * @param {object} [options.validationOptions] - Default options for the manifest validator.
   * @param {number} [options.minimumCalibrationPoints=6] - Minimum sanitized points required to fit.
   */
  constructor(options = {}) {
    this.optimizer = options.optimizer || new GazeCalibrationOptimizer(options.optimizerOptions || {});
    this.ownsBreaker = !options.circuitBreaker;
    this.breakerOptions = { ...(options.circuitBreakerOptions || {}) };
    this.breaker = options.circuitBreaker || new GazeDropoutCircuitBreaker(this.breakerOptions);
    this.validationOptions = { ...(options.validationOptions || {}) };

    const requestedMin = Number(options.minimumCalibrationPoints);
    this.minimumCalibrationPoints = Math.max(
      MIN_FIT_POINTS,
      Number.isFinite(requestedMin) && requestedMin > 0 ? Math.ceil(requestedMin) : MIN_FIT_POINTS
    );

    this.status = SessionStatus.UNCALIBRATED;
    this.gridId = null;
    this.layout = null;
    this.screenResolution = null;
    this.calibrationPointCount = 0;
    this.accuracy = null;
    this.calibratedAt = null;
    this.errors = [];

    this.framesTotal = 0;
    this.framesMeasured = 0;
    this.framesDegraded = 0;
    this.framesUnready = 0;
    this.hasValidCoordinate = false;
  }

  /**
   * True only after a manifest passed validation and the polynomial fit succeeded.
   * @returns {boolean}
   */
  get isCalibrated() {
    return this.status === SessionStatus.CALIBRATED && this.optimizer.isCalibrated === true;
  }

  /**
   * The fitted pupil -> screen-pixel predictor. Only meaningful while
   * {@link isCalibrated} is true; it is reset to an unfitted state by every
   * calibration attempt and by {@link reset}.
   * @returns {GazeCalibrationOptimizer}
   */
  get predictor() {
    return this.optimizer;
  }

  /**
   * Runs one full calibration pass: reset previous session state, validate the
   * raw manifest, fit pupil -> screen-pixel polynomial coefficients, and rate
   * the spatial accuracy.
   *
   * @param {object} manifest - Raw calibration manifest (same shape accepted by
   *   validateAndSanitizeCalibrationManifest).
   * @param {object} [validationOptions] - Per-call overrides for the validator.
   * @returns {{
   *   success: boolean,
   *   status: string,
   *   errors: string[],
   *   calibrated: boolean,
   *   pointCount: number,
   *   gridId?: string,
   *   layout?: string,
   *   screenResolution?: { widthPx: number, heightPx: number },
   *   targetSpace?: string,
   *   accuracy?: object,
   *   accuracyRating?: string,
   *   coefficients?: { coeffX: number[], coeffY: number[] },
   *   calibratedAt?: string
   * }}
   */
  calibrate(manifest, validationOptions = {}) {
    // A new calibration attempt must never inherit the previous round's
    // coefficients, extrapolation velocity, circuit state, or session metrics.
    this._resetPredictor();
    this._resetCircuitBreaker();
    this._resetOnlineCounters();
    this._clearCalibrationMetadata();

    let validation;
    try {
      validation = validateAndSanitizeCalibrationManifest(manifest, {
        ...this.validationOptions,
        ...(validationOptions || {}),
      });
    } catch (error) {
      // A hostile/garbled manifest must surface as a validation failure, not a throw.
      return this._failCalibration(SessionStatus.INVALID_MANIFEST, [
        `Calibration manifest validation threw: ${error && error.message ? error.message : String(error)}`,
      ]);
    }

    if (!validation || validation.valid !== true) {
      const errors =
        validation && Array.isArray(validation.errors) && validation.errors.length > 0
          ? validation.errors
          : ['Calibration manifest validation failed without a diagnostic'];
      return this._failCalibration(SessionStatus.INVALID_MANIFEST, errors);
    }

    const sanitized = validation.sanitizedManifest;
    const points = sanitized && Array.isArray(sanitized.points) ? sanitized.points : [];

    if (points.length < this.minimumCalibrationPoints) {
      return this._failCalibration(SessionStatus.FIT_FAILED, [
        `Insufficient calibration points for polynomial fit: got ${points.length}, required at least ${this.minimumCalibrationPoints}`,
      ]);
    }

    const { widthPx, heightPx } = sanitized.screenResolution;

    try {
      // Pupil coordinates come from each fixation cluster centroid; the target
      // is targetNormalized denormalized into screen pixels so the fitted
      // mapping and its accuracy rating are both expressed in screen pixels.
      for (const point of points) {
        this.optimizer.addCalibrationPoint(
          point.measuredCentroid.x,
          point.measuredCentroid.y,
          point.targetNormalized.x * widthPx,
          point.targetNormalized.y * heightPx
        );
      }

      const fit = this.optimizer.calibrate();
      const accuracy = this.optimizer.evaluateAccuracy();

      this.status = SessionStatus.CALIBRATED;
      this.gridId = sanitized.gridId;
      this.layout = sanitized.layout;
      this.screenResolution = { widthPx, heightPx };
      this.calibrationPointCount = points.length;
      this.accuracy = accuracy;
      this.calibratedAt = sanitized.calibratedAt;
      this.errors = [];

      return {
        success: true,
        status: SessionStatus.CALIBRATED,
        errors: [],
        calibrated: true,
        pointCount: points.length,
        gridId: this.gridId,
        layout: this.layout,
        screenResolution: { ...this.screenResolution },
        targetSpace: 'SCREEN_PIXELS',
        accuracy: { ...accuracy },
        accuracyRating: accuracy.rating,
        coefficients: {
          coeffX: [...fit.coeffX],
          coeffY: [...fit.coeffY],
        },
        calibratedAt: this.calibratedAt,
      };
    } catch (error) {
      // Leave no partially-fed points behind if the solver rejects the grid.
      this._resetPredictor();
      return this._failCalibration(SessionStatus.FIT_FAILED, [
        error && error.message ? error.message : String(error),
      ]);
    }
  }

  /**
   * Processes one raw per-frame gaze sample through dropout gating and, when a
   * calibration is active, maps the surviving pupil coordinate to screen pixels.
   *
   * Never throws. Uncalibrated/failed sessions return `ready: false`.
   *
   * @param {object|null} frame - Raw sample: `{ x, y, confidence?, timestamp? }`
   *   where x/y are pupil-space coordinates.
   * @param {number} [now] - Frame timestamp in ms; falls back to frame.timestamp,
   *   then Date.now().
   * @returns {object} Online prediction envelope.
   */
  processGazeFrame(frame, now) {
    const timestamp = Number.isFinite(now)
      ? now
      : frame && Number.isFinite(frame.timestamp)
        ? frame.timestamp
        : Date.now();

    this.framesTotal++;

    if (!this.isCalibrated) {
      this.framesUnready++;
      return {
        ready: false,
        calibrated: false,
        valid: false,
        measured: false,
        degraded: false,
        source: FrameSource.NONE,
        strategy: 'NOT_READY',
        degradationPolicy: 'NONE',
        circuitState: this.breaker ? this.breaker.state : CircuitState.CLOSED,
        pupil: null,
        screen: null,
        confidence: 0,
        interpolated: false,
        dropoutCount: 0,
        timestamp,
        reason: 'NOT_CALIBRATED',
      };
    }

    // Whether any genuine sensor coordinate has been seen this session decides
    // if a dead-reckoning output is a real extrapolation or just the breaker's
    // zero-filled placeholder created before the first valid sample.
    const breakerOutput = this.breaker.processFrame(frame, timestamp);
    const hasRealCoordinate = breakerOutput.strategy !== FallbackStrategy.DEAD_RECKONING;
    const hadPriorSample = this.hasValidCoordinate && Boolean(this.breaker.lastValidSample);

    // The breaker can still be internally OPEN while emitting a pass-through
    // frame inside the recovery window, so trust the more severe of the two.
    const circuitState = moreSevereState(
      this.breaker.state,
      breakerOutput.circuitState || CircuitState.CLOSED
    );

    const hasPupilCoordinate =
      Number.isFinite(breakerOutput.x) &&
      Number.isFinite(breakerOutput.y) &&
      (hasRealCoordinate || hadPriorSample);

    // A genuine sensor coordinate can seed later dead-reckoning extrapolation.
    if (hasRealCoordinate && Number.isFinite(breakerOutput.x) && Number.isFinite(breakerOutput.y)) {
      this.hasValidCoordinate = true;
    }

    if (!hasPupilCoordinate) {
      this.framesDegraded++;
      return {
        ready: true,
        calibrated: true,
        valid: false,
        measured: false,
        degraded: true,
        source: FrameSource.NONE,
        strategy: breakerOutput.strategy,
        degradationPolicy: circuitState === CircuitState.OPEN ? 'CIRCUIT_OPEN' : 'NO_SAMPLE',
        circuitState,
        pupil: null,
        screen: null,
        clamped: false,
        confidence: Number.isFinite(breakerOutput.confidence) ? breakerOutput.confidence : 0,
        interpolated: Boolean(breakerOutput.interpolated),
        dropoutCount: breakerOutput.dropoutCount || 0,
        timestamp: breakerOutput.timestamp ?? timestamp,
        reason: 'NO_VALID_SAMPLE',
      };
    }

    let source = FrameSource.MEASURED;
    if (breakerOutput.strategy === FallbackStrategy.DEAD_RECKONING) {
      source = FrameSource.EXTRAPOLATED;
    } else if (breakerOutput.strategy === FallbackStrategy.INTERPOLATED_CANARY) {
      source = FrameSource.BLENDED;
    }

    // `measured` describes the coordinate lineage only; `degraded` additionally
    // covers a circuit that has not returned to CLOSED yet.
    const measured = source === FrameSource.MEASURED && breakerOutput.interpolated !== true;
    const nominal = measured && circuitState === CircuitState.CLOSED;
    const degraded = !nominal;

    let prediction;
    try {
      prediction = this.optimizer.mapGaze(breakerOutput.x, breakerOutput.y);
    } catch {
      // Defensive: a predictor invalidated outside the coordinator must degrade,
      // never break the per-frame hot path.
      prediction = { x: 0, y: 0, valid: false };
    }
    let screen = prediction.valid ? { x: prediction.x, y: prediction.y } : null;
    let clamped = false;

    // Extrapolated/blended pupil coordinates have no accuracy guarantee; keep
    // those predictions inside the viewport and say so explicitly. A directly
    // measured coordinate is never silently altered.
    if (screen && !measured && this.screenResolution) {
      const clampedX = clampToRange(screen.x, 0, this.screenResolution.widthPx);
      const clampedY = clampToRange(screen.y, 0, this.screenResolution.heightPx);
      clamped = clampedX !== screen.x || clampedY !== screen.y;
      screen = { x: clampedX, y: clampedY };
    }

    if (measured && nominal) {
      this.framesMeasured++;
    } else {
      this.framesDegraded++;
    }

    return {
      ready: true,
      calibrated: true,
      valid: Boolean(screen),
      measured,
      degraded,
      source,
      strategy: breakerOutput.strategy,
      degradationPolicy: nominal
        ? 'NONE'
        : circuitState === CircuitState.OPEN
          ? 'CIRCUIT_OPEN'
          : breakerOutput.strategy,
      circuitState,
      pupil: { x: breakerOutput.x, y: breakerOutput.y },
      screen,
      clamped,
      confidence: Number.isFinite(breakerOutput.confidence) ? breakerOutput.confidence : 0,
      interpolated: Boolean(breakerOutput.interpolated),
      dropoutCount: breakerOutput.dropoutCount || 0,
      timestamp: breakerOutput.timestamp ?? timestamp,
      reason: degraded ? 'DEGRADED_FALLBACK' : 'OK',
    };
  }

  /**
   * Returns the current session snapshot, including whether calibration
   * succeeded, point count, accuracy rating, and circuit-breaker telemetry.
   *
   * @returns {object}
   */
  getSessionStatus() {
    return {
      calibrated: this.isCalibrated,
      status: this.status,
      gridId: this.gridId,
      layout: this.layout,
      screenResolution: this.screenResolution ? { ...this.screenResolution } : null,
      pointCount: this.calibrationPointCount,
      accuracy: this.accuracy ? { ...this.accuracy } : null,
      accuracyRating: this.accuracy ? this.accuracy.rating : 'UNRATED',
      calibratedAt: this.calibratedAt,
      errors: [...this.errors],
      circuitBreaker: this._getCircuitMetrics(),
      online: {
        totalFrames: this.framesTotal,
        measuredFrames: this.framesMeasured,
        degradedFrames: this.framesDegraded,
        unreadyFrames: this.framesUnready,
      },
    };
  }

  /**
   * Clears the fitted predictor, circuit breaker, calibration metadata, and
   * session counters, returning the coordinator to its initial state.
   */
  reset() {
    this._resetPredictor();
    this._resetCircuitBreaker();
    this._resetOnlineCounters();
    this._clearCalibrationMetadata();
    this.status = SessionStatus.UNCALIBRATED;
  }

  /**
   * @private
   */
  _resetOnlineCounters() {
    this.framesTotal = 0;
    this.framesMeasured = 0;
    this.framesDegraded = 0;
    this.framesUnready = 0;
  }

  /**
   * @private
   */
  _resetPredictor() {
    this.hasValidCoordinate = false;
    if (this.optimizer && typeof this.optimizer.reset === 'function') {
      this.optimizer.reset();
    }
  }

  /**
   * @private
   */
  _resetCircuitBreaker() {
    if (!this.breaker) return;

    // For a breaker this coordinator created, reinstantiate it: that guarantees
    // no stale last sample, extrapolation velocity, circuit state, or metrics
    // can leak across calibration rounds, whatever fields the breaker adds.
    if (this.ownsBreaker) {
      this.breaker = new GazeDropoutCircuitBreaker(this.breakerOptions);
      return;
    }

    // Externally supplied breaker: reset in place and clear session telemetry.
    if (typeof this.breaker.reset === 'function') {
      this.breaker.reset();
    }
    // reset() intentionally preserves lifetime counters; a new calibration
    // round starts a new session, so zero the session-scoped telemetry too.
    for (const key of [
      'tripCount',
      'totalEvaluated',
      'interpolatedFrames',
      'consecutiveDropouts',
      'consecutiveSuccesses',
    ]) {
      if (typeof this.breaker[key] === 'number') {
        this.breaker[key] = 0;
      }
    }
  }

  /**
   * @private
   */
  _clearCalibrationMetadata() {
    this.gridId = null;
    this.layout = null;
    this.screenResolution = null;
    this.calibrationPointCount = 0;
    this.accuracy = null;
    this.calibratedAt = null;
    this.errors = [];
  }

  /**
   * @private
   * @param {string} status
   * @param {string[]} errors
   */
  _failCalibration(status, errors) {
    this.status = status;
    this.errors = Array.isArray(errors) ? [...errors] : [String(errors)];
    return {
      success: false,
      status,
      errors: [...this.errors],
      calibrated: false,
      pointCount: 0,
    };
  }

  /**
   * @private
   */
  _getCircuitMetrics() {
    if (this.breaker && typeof this.breaker.getMetrics === 'function') {
      return { ...this.breaker.getMetrics() };
    }
    return {
      state: CircuitState.CLOSED,
      tripCount: 0,
      totalEvaluated: 0,
      interpolatedFrames: 0,
      consecutiveDropouts: 0,
    };
  }
}
