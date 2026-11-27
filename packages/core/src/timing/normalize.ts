import type { BPMChange, Stop } from "../chart/model";

export const DEFAULT_BPM = 120;
export const DEFAULT_OFFSET = 0;

/**
 * Keep only usable BPM entries, sort them, and resolve duplicate beats
 * (the last entry for a beat wins). No defaults are injected here.
 */
export function sanitizeBpmChanges(changes: readonly BPMChange[] | null | undefined): BPMChange[] {
	const byBeat = new Map<number, BPMChange>();

	for (const change of changes ?? []) {
		if (!change) continue;
		const { beat, bpm } = change;
		if (!Number.isFinite(beat) || beat < 0) continue;
		if (!Number.isFinite(bpm) || bpm <= 0) continue;
		byBeat.set(beat, { beat, bpm });
	}

	return [...byBeat.values()].sort((a, b) => a.beat - b.beat);
}

/**
 * Produce a complete BPM timeline: at least one entry, anchored at beat 0.
 */
export function normalizeBpmChanges(changes: readonly BPMChange[] | null | undefined): BPMChange[] {
	const sorted = sanitizeBpmChanges(changes);
	if (sorted.length === 0) {
		return [{ beat: 0, bpm: DEFAULT_BPM }];
	}

	// A timeline that starts after beat 0 still needs a BPM for the opening
	// beats; reuse the first known BPM instead of extrapolating a phantom one.
	const first = sorted[0];
	if (first && first.beat > 0) {
		sorted.unshift({ beat: 0, bpm: first.bpm });
	}

	return sorted;
}

/**
 * Keep only usable stop entries (positive duration, finite non-negative beat)
 * and sort them by beat. Multiple stops on the same beat are preserved because
 * their durations stack in StepMania.
 */
export function normalizeStops(stops: readonly Stop[] | null | undefined): Stop[] {
	const result: Stop[] = [];

	for (const stop of stops ?? []) {
		if (!stop) continue;
		const { beat, duration } = stop;
		if (!Number.isFinite(beat) || beat < 0) continue;
		if (!Number.isFinite(duration) || duration <= 0) continue;
		result.push({ beat, duration });
	}

	return result.sort((a, b) => a.beat - b.beat);
}

/**
 * Return the offset when it is a finite number, otherwise undefined so callers
 * can fall back to the next source.
 */
export function normalizeOffset(offset: number | null | undefined): number | undefined {
	if (typeof offset !== "number" || !Number.isFinite(offset)) return undefined;
	return offset;
}
