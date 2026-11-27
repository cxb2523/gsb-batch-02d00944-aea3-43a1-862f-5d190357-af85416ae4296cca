import type { BPMChange, Chart, ChartDifficulty, Stop } from "../chart/model";
import {
	DEFAULT_BPM,
	DEFAULT_OFFSET,
	normalizeBpmChanges,
	normalizeOffset,
	normalizeStops,
	sanitizeBpmChanges,
} from "./normalize";

/**
 * The timing data a single difficulty actually runs on: BPM changes, stops,
 * and audio offset after applying per-difficulty overrides on top of the
 * file-level values and, finally, the built-in defaults.
 */
export interface EffectiveTimeline {
	bpmChanges: BPMChange[];
	stops: Stop[];
	offset: number;
	/** Where each piece of timing came from, mainly for diagnostics/tests. */
	sources: {
		bpmChanges: "difficulty" | "chart" | "default";
		stops: "difficulty" | "chart" | "default";
		offset: "difficulty" | "chart" | "default";
	};
}

function hasUsableBpms(changes: readonly BPMChange[] | undefined): changes is BPMChange[] {
	// A BPM override must contain at least one valid tempo entry; an empty or
	// entirely invalid list cannot drive a timeline, so fall back.
	return Array.isArray(changes) && sanitizeBpmChanges(changes).length > 0;
}

function hasStopsOverride(stops: readonly Stop[] | undefined): stops is Stop[] {
	// A present stops list is an override even when empty: "#STOPS:;" on a
	// difficulty means that difficulty has no stops, not "inherit the song's".
	return Array.isArray(stops);
}

/**
 * Resolve the timeline for one difficulty.
 *
 * Precedence is per field: difficulty override -> file-level value -> default
 * (BPM 120, offset 0, no stops). Missing, blank, or invalid overrides fall
 * back instead of throwing. An override replaces the file-level value for that
 * field; fields without an override inherit the file-level value.
 */
export function resolveEffectiveTimeline(chart: Chart, difficulty?: ChartDifficulty | null): EffectiveTimeline {
	const chartBpmChanges = chart.bpmChanges ?? [];
	const chartStops = chart.stops ?? [];
	const chartOffset = normalizeOffset(chart.offset);

	const difficultyBpms = difficulty?.bpmChanges;
	const difficultyStops = difficulty?.stops;
	const difficultyOffset = normalizeOffset(difficulty?.offset);

	const useDifficultyBpms = hasUsableBpms(difficultyBpms);
	const useDifficultyStops = hasStopsOverride(difficultyStops);

	const bpmSource: EffectiveTimeline["sources"]["bpmChanges"] = useDifficultyBpms
		? "difficulty"
		: chartBpmChanges.length > 0
			? "chart"
			: "default";

	const stopSource: EffectiveTimeline["sources"]["stops"] = useDifficultyStops
		? "difficulty"
		: chartStops.length > 0
			? "chart"
			: "default";

	const offsetSource: EffectiveTimeline["sources"]["offset"] =
		difficultyOffset !== undefined ? "difficulty" : chartOffset !== undefined ? "chart" : "default";

	const rawBpms = useDifficultyBpms
		? difficultyBpms
		: chartBpmChanges.length > 0
			? chartBpmChanges
			: [{ beat: 0, bpm: DEFAULT_BPM }];

	return {
		bpmChanges: normalizeBpmChanges(rawBpms),
		stops: normalizeStops(useDifficultyStops ? difficultyStops : chartStops),
		offset: difficultyOffset !== undefined ? difficultyOffset : (chartOffset ?? DEFAULT_OFFSET),
		sources: { bpmChanges: bpmSource, stops: stopSource, offset: offsetSource },
	};
}
