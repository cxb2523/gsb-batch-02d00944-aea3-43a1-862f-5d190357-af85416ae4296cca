import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GazeCalibrationSessionCoordinator,
  FrameSource,
  SessionStatus,
} from '../assets/js/gaze_calibration_session_coordinator.js';
import { CircuitState, FallbackStrategy, GazeDropoutCircuitBreaker } from '../assets/js/gaze_dropout_circuit_breaker.js';

const SCREEN = { widthPx: 1920, heightPx: 1080 };

/**
 * Builds one calibration point whose fixation samples cluster around a
 * synthetic pupil centroid. The centroid is an exact affine function of the
 * normalized target, so the 2nd-order polynomial fit is exact.
 */
function buildPoint(index, targetX, targetY) {
  const centroidX = 0.2 + 0.6 * targetX;
  const centroidY = 0.25 + 0.5 * targetY;
  const jitter = [
    [0.001, -0.001],
    [-0.001, 0.001],
    [0.0, 0.0],
    [0.0005, 0.0005],
  ];
  return {
    pointId: `p${index}`,
    targetX,
    targetY,
    samples: jitter.map(([dx, dy]) => ({
      gazeX: centroidX + dx,
      gazeY: centroidY + dy,
      confidence: 0.95,
      pupilDiameterMm: 3.5,
    })),
  };
}

/** 3x3 grid covering 0.1..0.9 of the screen in both axes. */
function buildNinePointManifest() {
  const coords = [0.1, 0.5, 0.9];
  const points = [];
  let index = 0;
  for (const ty of coords) {
    for (const tx of coords) {
      points.push(buildPoint(index++, tx, ty));
    }
  }
  return {
    gridId: 'calib-session-001',
    layout: '9-point',
    screenResolution: { ...SCREEN },
    points,
  };
}

/** 5 valid targets: enough for the manifest contract, too few for the 6-term fit. */
function buildFivePointManifest() {
  const targets = [
    [0.05, 0.05],
    [0.95, 0.05],
    [0.95, 0.95],
    [0.05, 0.95],
    [0.5, 0.5],
  ];
  return {
    gridId: 'calib-session-short',
    layout: 'custom',
    screenResolution: { ...SCREEN },
    points: targets.map(([tx, ty], i) => buildPoint(i, tx, ty)),
  };
}

function createCoordinator(breakerOptions = {}) {
  return new GazeCalibrationSessionCoordinator({
    optimizerOptions: { pixelsPerDegree: 35.0, ridgeLambda: 1e-8 },
    circuitBreakerOptions: {
      dropoutThreshold: 3,
      recoveryWindowMs: 200,
      halfOpenSuccessThreshold: 2,
      ...breakerOptions,
    },
  });
}

function calibratedCoordinator(breakerOptions = {}) {
  const coordinator = createCoordinator(breakerOptions);
  const result = coordinator.calibrate(buildNinePointManifest());
  assert.equal(result.success, true, `calibration failed: ${result.errors.join('; ')}`);
  return coordinator;
}

test('calibrate: valid manifest fits predictor and reports calibrated session status', () => {
  const coordinator = createCoordinator();
  const result = coordinator.calibrate(buildNinePointManifest());

  assert.equal(result.success, true);
  assert.equal(result.status, SessionStatus.CALIBRATED);
  assert.equal(result.calibrated, true);
  assert.equal(result.pointCount, 9);
  assert.equal(result.targetSpace, 'SCREEN_PIXELS');
  assert.equal(result.gridId, 'calib-session-001');
  assert.deepEqual(result.screenResolution, SCREEN);
  assert.equal(result.accuracy.rating, 'EXCELLENT');
  assert.ok(result.accuracy.rmsePixels < 2.0, `expected tight fit, got RMSE ${result.accuracy.rmsePixels}`);
  assert.equal(result.coefficients.coeffX.length, 6);
  assert.equal(result.coefficients.coeffY.length, 6);

  const status = coordinator.getSessionStatus();
  assert.equal(status.calibrated, true);
  assert.equal(status.status, SessionStatus.CALIBRATED);
  assert.equal(status.pointCount, 9);
  assert.equal(status.accuracyRating, 'EXCELLENT');
  assert.equal(status.accuracy.rating, 'EXCELLENT');
  assert.deepEqual(status.errors, []);
  assert.equal(status.circuitBreaker.state, CircuitState.CLOSED);
  assert.equal(status.circuitBreaker.tripCount, 0);
  assert.equal(status.circuitBreaker.totalEvaluated, 0);
  assert.equal(status.online.totalFrames, 0);
});

test('online: calibrated session maps a measured pupil centroid to the expected screen pixel', () => {
  const coordinator = calibratedCoordinator();

  // Target (0.5, 0.5) -> screen (960, 540); its centroid is (0.5, 0.5).
  const result = coordinator.processGazeFrame({ x: 0.5, y: 0.5, confidence: 0.95 }, 1000);

  assert.equal(result.ready, true);
  assert.equal(result.calibrated, true);
  assert.equal(result.valid, true);
  assert.equal(result.measured, true);
  assert.equal(result.degraded, false);
  assert.equal(result.source, FrameSource.MEASURED);
  assert.equal(result.strategy, FallbackStrategy.PASSTHROUGH);
  assert.equal(result.degradationPolicy, 'NONE');
  assert.equal(result.circuitState, CircuitState.CLOSED);
  assert.equal(result.clamped, false);
  assert.ok(Math.abs(result.screen.x - 960) < 5, `expected x≈960, got ${result.screen.x}`);
  assert.ok(Math.abs(result.screen.y - 540) < 5, `expected y≈540, got ${result.screen.y}`);

  // Top-left target (0.1, 0.1) -> (192, 108); centroid is (0.26, 0.30).
  const corner = coordinator.processGazeFrame({ x: 0.26, y: 0.30, confidence: 0.9 }, 1016);
  assert.ok(Math.abs(corner.screen.x - 192) < 5, `expected x≈192, got ${corner.screen.x}`);
  assert.ok(Math.abs(corner.screen.y - 108) < 5, `expected y≈108, got ${corner.screen.y}`);

  const status = coordinator.getSessionStatus();
  assert.equal(status.online.totalFrames, 2);
  assert.equal(status.online.measuredFrames, 2);
  assert.equal(status.online.degradedFrames, 0);
  assert.equal(status.circuitBreaker.totalEvaluated, 2);
});

test('online: uncalibrated session returns not-ready frames and never throws', () => {
  const coordinator = createCoordinator();

  const validShaped = coordinator.processGazeFrame({ x: 0.5, y: 0.5, confidence: 0.99 }, 1000);
  assert.equal(validShaped.ready, false);
  assert.equal(validShaped.calibrated, false);
  assert.equal(validShaped.valid, false);
  assert.equal(validShaped.source, FrameSource.NONE);
  assert.equal(validShaped.reason, 'NOT_CALIBRATED');
  assert.equal(validShaped.screen, null);

  assert.doesNotThrow(() => coordinator.processGazeFrame(null, 1016));
  assert.doesNotThrow(() => coordinator.processGazeFrame({ x: NaN, y: NaN }, 1032));
  assert.doesNotThrow(() => coordinator.processGazeFrame(undefined));

  const status = coordinator.getSessionStatus();
  assert.equal(status.calibrated, false);
  assert.equal(status.status, SessionStatus.UNCALIBRATED);
  assert.equal(status.pointCount, 0);
  assert.equal(status.accuracyRating, 'UNRATED');
  assert.equal(status.online.unreadyFrames, 4);
});

test('calibrate: invalid manifest fails with error list and blocks fitting', () => {
  const coordinator = createCoordinator();

  const badManifest = {
    gridId: 'bad id with spaces!!',
    layout: '9-point',
    screenResolution: { widthPx: 100, heightPx: 50 },
    points: [
      { pointId: 'p0', targetX: 0.1, targetY: 0.1, samples: [] },
      { pointId: 'p1', targetX: 0.5, targetY: 0.5, samples: [] },
    ],
  };

  const result = coordinator.calibrate(badManifest);
  assert.equal(result.success, false);
  assert.equal(result.status, SessionStatus.INVALID_MANIFEST);
  assert.equal(result.calibrated, false);
  assert.equal(result.pointCount, 0);
  assert.ok(result.errors.length >= 3, 'expected a detailed error list');
  assert.ok(result.errors.some((e) => e.includes('Invalid gridId')));
  assert.ok(result.errors.some((e) => e.includes('Unsupported layout') || e.includes('Invalid screen widthPx')));
  assert.ok(result.errors.some((e) => e.includes('at least 5 targets')));

  // No predictor must have been created.
  assert.equal(coordinator.optimizer.isCalibrated, false);
  assert.equal(coordinator.optimizer.calibrationPoints.length, 0);

  const frame = coordinator.processGazeFrame({ x: 0.5, y: 0.5, confidence: 0.99 }, 1000);
  assert.equal(frame.ready, false);
  assert.equal(frame.reason, 'NOT_CALIBRATED');

  const status = coordinator.getSessionStatus();
  assert.equal(status.calibrated, false);
  assert.equal(status.status, SessionStatus.INVALID_MANIFEST);
  assert.ok(status.errors.length >= 3);
});

test('calibrate: manifest that passes contract but has too few points fails safely', () => {
  const coordinator = createCoordinator();
  const result = coordinator.calibrate(buildFivePointManifest());

  assert.equal(result.success, false);
  assert.equal(result.status, SessionStatus.FIT_FAILED);
  assert.equal(result.calibrated, false);
  assert.ok(result.errors.some((e) => e.includes('Insufficient calibration points')));

  // Even a stale optimizer from a mock scenario must not be reported calibrated.
  assert.equal(coordinator.optimizer.isCalibrated, false);
  assert.equal(coordinator.getSessionStatus().calibrated, false);
  assert.equal(coordinator.processGazeFrame({ x: 0.5, y: 0.5 }, 1000).ready, false);
});

test('online: low-confidence frames are treated as dropouts by the breaker', () => {
  const coordinator = calibratedCoordinator({ dropoutThreshold: 2 });

  const measured = coordinator.processGazeFrame({ x: 0.5, y: 0.5, confidence: 0.9 }, 1000);
  assert.equal(measured.measured, true);

  const lowConfidence = coordinator.processGazeFrame({ x: 0.5, y: 0.5, confidence: 0.05 }, 1016);
  assert.equal(lowConfidence.measured, false);
  assert.equal(lowConfidence.degraded, true);
  assert.equal(lowConfidence.source, FrameSource.EXTRAPOLATED);
  assert.equal(lowConfidence.strategy, FallbackStrategy.DEAD_RECKONING);
  assert.equal(lowConfidence.reason, 'DEGRADED_FALLBACK');
});

test('online: first-ever dropout yields no coordinate instead of a fake prediction', () => {
  const coordinator = calibratedCoordinator({ dropoutThreshold: 3 });

  // No valid sample has ever been seen, so dead reckoning has nothing to seed from.
  const frame = coordinator.processGazeFrame({ x: NaN, y: NaN }, 1000);
  assert.equal(frame.ready, true);
  assert.equal(frame.valid, false);
  assert.equal(frame.measured, false);
  assert.equal(frame.degraded, true);
  assert.equal(frame.source, FrameSource.NONE);
  assert.equal(frame.screen, null);
  assert.equal(frame.reason, 'NO_VALID_SAMPLE');
});

test('online: repeated dropouts trip the breaker and extrapolated output is labelled degraded', () => {
  const coordinator = calibratedCoordinator({ dropoutThreshold: 3, recoveryWindowMs: 200 });

  coordinator.processGazeFrame({ x: 0.4, y: 0.4, confidence: 0.95 }, 1000);
  coordinator.processGazeFrame({ x: 0.42, y: 0.41, confidence: 0.95 }, 1016);
  coordinator.processGazeFrame(null, 1032); // dropout 1
  const second = coordinator.processGazeFrame(null, 1048); // dropout 2

  assert.equal(second.degraded, true);
  assert.equal(second.measured, false);
  assert.equal(second.source, FrameSource.EXTRAPOLATED);
  assert.equal(second.strategy, FallbackStrategy.DEAD_RECKONING);
  assert.equal(second.degradationPolicy, FallbackStrategy.DEAD_RECKONING);
  assert.equal(second.circuitState, CircuitState.CLOSED);

  const tripped = coordinator.processGazeFrame(null, 1064); // dropout 3 -> OPEN
  assert.equal(tripped.circuitState, CircuitState.OPEN);
  assert.equal(tripped.degradationPolicy, 'CIRCUIT_OPEN');
  assert.equal(tripped.measured, false, 'extrapolated output must never claim to be measured');
  assert.equal(tripped.degraded, true);
  assert.equal(tripped.source, FrameSource.EXTRAPOLATED);
  assert.equal(tripped.strategy, FallbackStrategy.DEAD_RECKONING);
  assert.ok(tripped.pupil && Number.isFinite(tripped.pupil.x));
  assert.ok(tripped.screen, 'extrapolated screen coordinate is still provided, but degraded');
  assert.ok(
    tripped.screen.x >= 0 && tripped.screen.x <= SCREEN.widthPx &&
      tripped.screen.y >= 0 && tripped.screen.y <= SCREEN.heightPx,
    'degraded prediction must stay inside the viewport'
  );

  const status = coordinator.getSessionStatus();
  assert.equal(status.circuitBreaker.state, CircuitState.OPEN);
  assert.equal(status.circuitBreaker.tripCount, 1);
  assert.ok(status.circuitBreaker.interpolatedFrames >= 3);
  assert.ok(status.online.degradedFrames >= 3);
});

test('online: HALF_OPEN recovery frames are reported as blended canary output', () => {
  const coordinator = calibratedCoordinator({
    dropoutThreshold: 2,
    recoveryWindowMs: 100,
    halfOpenSuccessThreshold: 2,
  });

  coordinator.processGazeFrame({ x: 0.5, y: 0.5, confidence: 0.9 }, 1000);
  coordinator.processGazeFrame(null, 1016);
  coordinator.processGazeFrame(null, 1032); // trip -> OPEN

  assert.equal(coordinator.breaker.state, CircuitState.OPEN);

  // Still inside the recovery window: breaker stays OPEN even for a valid frame.
  const insideWindow = coordinator.processGazeFrame({ x: 0.52, y: 0.5, confidence: 0.9 }, 1060);
  assert.equal(insideWindow.circuitState, CircuitState.OPEN);
  assert.equal(insideWindow.degraded, true);

  // Recovery window elapsed: probe transitions to HALF_OPEN and blends.
  const probe = coordinator.processGazeFrame({ x: 0.54, y: 0.51, confidence: 0.85 }, 1150);
  assert.equal(probe.circuitState, CircuitState.HALF_OPEN);
  assert.equal(probe.strategy, FallbackStrategy.INTERPOLATED_CANARY);
  assert.equal(probe.source, FrameSource.BLENDED);
  assert.equal(probe.degraded, true);
  assert.equal(probe.measured, false);
  assert.equal(probe.interpolated, true);
  assert.ok(probe.screen, 'canary frames still produce a degraded prediction');

  const status = coordinator.getSessionStatus();
  assert.equal(status.circuitBreaker.state, CircuitState.HALF_OPEN);
});

test('calibrate: re-calibration resets breaker velocity, extrapolation and predictor state', () => {
  const coordinator = calibratedCoordinator({
    dropoutThreshold: 2,
    recoveryWindowMs: 100,
    halfOpenSuccessThreshold: 2,
  });

  // Dirty the session: build velocity, trip the breaker, accumulate metrics.
  coordinator.processGazeFrame({ x: 0.2, y: 0.2, confidence: 0.9 }, 1000);
  coordinator.processGazeFrame({ x: 0.6, y: 0.6, confidence: 0.9 }, 1016);
  coordinator.processGazeFrame(null, 1032);
  coordinator.processGazeFrame(null, 1048);
  assert.equal(coordinator.breaker.state, CircuitState.OPEN);
  assert.notDeepEqual(coordinator.breaker.velocity, { vx: 0, vy: 0 });

  const statusBefore = coordinator.getSessionStatus();
  assert.equal(statusBefore.circuitBreaker.state, CircuitState.OPEN);
  assert.equal(statusBefore.circuitBreaker.tripCount, 1);
  assert.ok(statusBefore.circuitBreaker.totalEvaluated >= 4);
  assert.ok(statusBefore.online.totalFrames >= 4);

  // Re-calibrate with a fresh manifest.
  const result = coordinator.calibrate(buildNinePointManifest());
  assert.equal(result.success, true);

  // Circuit breaker fully cleared.
  assert.equal(coordinator.breaker.state, CircuitState.CLOSED);
  assert.equal(coordinator.breaker.consecutiveDropouts, 0);
  assert.equal(coordinator.breaker.consecutiveSuccesses, 0);
  assert.equal(coordinator.breaker.lastValidSample, null);
  assert.deepEqual(coordinator.breaker.velocity, { vx: 0, vy: 0 });
  assert.equal(coordinator.breaker.tripCount, 0);
  assert.equal(coordinator.breaker.totalEvaluated, 0);
  assert.equal(coordinator.breaker.interpolatedFrames, 0);

  // Predictor rebuilt from only the new manifest's points.
  assert.equal(coordinator.optimizer.calibrationPoints.length, 9);
  assert.equal(coordinator.optimizer.isCalibrated, true);

  const statusAfter = coordinator.getSessionStatus();
  assert.equal(statusAfter.calibrated, true);
  assert.equal(statusAfter.pointCount, 9);
  assert.equal(statusAfter.circuitBreaker.state, CircuitState.CLOSED);
  assert.equal(statusAfter.circuitBreaker.tripCount, 0);
  assert.equal(statusAfter.circuitBreaker.totalEvaluated, 0);
  assert.equal(statusAfter.online.totalFrames, 0);
  assert.equal(statusAfter.online.degradedFrames, 0);

  // First post-reset dropout cannot extrapolate from the stale pre-reset sample.
  const afterReset = coordinator.processGazeFrame(null, 2000);
  assert.equal(afterReset.valid, false);
  assert.equal(afterReset.reason, 'NO_VALID_SAMPLE');
  assert.equal(afterReset.source, FrameSource.NONE);
  assert.notEqual(afterReset.strategy, FallbackStrategy.INTERPOLATED_CANARY);
});

test('calibrate: failed re-calibration also clears the previous working predictor', () => {
  const coordinator = calibratedCoordinator();

  const good = coordinator.processGazeFrame({ x: 0.5, y: 0.5, confidence: 0.9 }, 1000);
  assert.equal(good.valid, true);

  const result = coordinator.calibrate(null);
  assert.equal(result.success, false);
  assert.equal(result.status, SessionStatus.INVALID_MANIFEST);
  assert.equal(coordinator.optimizer.isCalibrated, false);

  const frame = coordinator.processGazeFrame({ x: 0.5, y: 0.5, confidence: 0.9 }, 1016);
  assert.equal(frame.ready, false);
  assert.equal(frame.reason, 'NOT_CALIBRATED');
});

test('calibrate: an injected circuit breaker is also reset between rounds', () => {
  const injectedBreaker = new GazeDropoutCircuitBreaker({
    dropoutThreshold: 2,
    recoveryWindowMs: 50,
  });
  const coordinator = new GazeCalibrationSessionCoordinator({
    optimizerOptions: { pixelsPerDegree: 35.0, ridgeLambda: 1e-8 },
    circuitBreaker: injectedBreaker,
  });

  assert.equal(coordinator.calibrate(buildNinePointManifest()).success, true);
  coordinator.processGazeFrame({ x: 0.5, y: 0.5, confidence: 0.9 }, 1000);
  coordinator.processGazeFrame(null, 1016);
  coordinator.processGazeFrame(null, 1032); // OPEN
  assert.equal(injectedBreaker.state, CircuitState.OPEN);

  assert.equal(coordinator.calibrate(buildNinePointManifest()).success, true);

  // Same instance is reused, but every piece of session state is cleared.
  assert.equal(coordinator.breaker, injectedBreaker);
  assert.equal(injectedBreaker.state, CircuitState.CLOSED);
  assert.equal(injectedBreaker.lastValidSample, null);
  assert.deepEqual(injectedBreaker.velocity, { vx: 0, vy: 0 });
  assert.equal(injectedBreaker.tripCount, 0);
  assert.equal(injectedBreaker.totalEvaluated, 0);
  assert.equal(injectedBreaker.interpolatedFrames, 0);
});

test('online: every degraded strategy marks measured=false and names its policy', () => {
  const coordinator = calibratedCoordinator({
    dropoutThreshold: 2,
    recoveryWindowMs: 50,
    halfOpenSuccessThreshold: 5,
  });

  // Measured frame: nominal.
  const nominal = coordinator.processGazeFrame({ x: 0.4, y: 0.45, confidence: 0.95 }, 1000);
  assert.equal(nominal.measured, true);
  assert.equal(nominal.degraded, false);
  assert.equal(nominal.degradationPolicy, 'NONE');

  // Dead-reckoning frame: degraded, source EXTRAPOLATED.
  const extrapolated = coordinator.processGazeFrame(null, 1016);
  assert.equal(extrapolated.measured, false);
  assert.equal(extrapolated.degraded, true);
  assert.equal(extrapolated.source, FrameSource.EXTRAPOLATED);

  // Trip the breaker, wait out the recovery window, then probe a valid frame.
  coordinator.processGazeFrame(null, 1032); // OPEN
  assert.equal(coordinator.breaker.state, CircuitState.OPEN);
  const probe = coordinator.processGazeFrame({ x: 0.41, y: 0.46, confidence: 0.9 }, 1100);
  assert.equal(probe.circuitState, CircuitState.HALF_OPEN);
  assert.equal(probe.measured, false);
  assert.equal(probe.degraded, true);
  assert.equal(probe.source, FrameSource.BLENDED);
  assert.equal(probe.degradationPolicy, FallbackStrategy.INTERPOLATED_CANARY);

  // No degraded frame in this sequence ever claimed to be a normal measurement.
  for (const frame of [extrapolated, probe]) {
    assert.equal(frame.measured, false);
    assert.equal(frame.degraded, true);
    assert.notEqual(frame.degradationPolicy, 'NONE');
  }
});

test('reset: returns the coordinator to a pristine uncalibrated state', () => {
  const coordinator = calibratedCoordinator();
  coordinator.processGazeFrame({ x: 0.5, y: 0.5, confidence: 0.9 }, 1000);

  coordinator.reset();

  const status = coordinator.getSessionStatus();
  assert.equal(status.calibrated, false);
  assert.equal(status.status, SessionStatus.UNCALIBRATED);
  assert.equal(status.pointCount, 0);
  assert.equal(status.screenResolution, null);
  assert.equal(status.accuracyRating, 'UNRATED');
  assert.equal(status.circuitBreaker.state, CircuitState.CLOSED);
  assert.equal(status.circuitBreaker.totalEvaluated, 0);
  assert.equal(status.online.totalFrames, 0);
  assert.equal(coordinator.optimizer.isCalibrated, false);
});
