import type { BPMChange, Chart, ChartDifficulty, Stop } from "../chart/model";
import { resolveEffectiveTimeline } from "./effective";
import { normalizeBpmChanges, normalizeStops } from "./normalize";

/**
 * Timing engine: converts between beats and audio time for a single
 * difficulty's effective timeline (BPM changes, stops, and offset).
 *
 * Both directions account for stops and may be negative (negative chart
 * offsets put beat 0 before the audio start). `getAudioTimeAtBeat` and
 * `timeToBeat` are inverses within floating point tolerance:
 * `timeToBeat(getAudioTimeAtBeat(b)) === b` for every beat `b`. Times that
 * fall inside a stop map back to the stop's beat, matching how a note on the
 * stop beat is judged.
 */
export class TimingEngine {
	private readonly bpmChanges: readonly BPMChange[];
	private readonly stops: readonly Stop[];
	private readonly offset: number;

	// Pre-computed musical (stop-free) time at each BPM change
	private readonly segmentTimes: readonly number[];
	// Audio time at which each stop begins / ends (stops are sequential)
	private readonly stopStartTimes: readonly number[];
	private readonly stopEndTimes: readonly number[];
	// Total stop duration that has elapsed once each stop has finished
	private readonly stopPrefixDurations: readonly number[];

	constructor(bpmChanges: BPMChange[], stops: Stop[], offset: number) {
		this.bpmChanges = normalizeBpmChanges(bpmChanges);
		this.stops = normalizeStops(stops);
		this.offset = Number.isFinite(offset) ? offset : 0;

		this.segmentTimes = this.computeSegmentTimes();

		const startTimes: number[] = [];
		const endTimes: number[] = [];
		const prefix: number[] = [];
		let cumulativeStop = 0;
		for (const stop of this.stops) {
			const start = this.musicalTimeAtBeat(stop.beat) + cumulativeStop;
			startTimes.push(start);
			endTimes.push(start + stop.duration);
			cumulativeStop += stop.duration;
			prefix.push(cumulativeStop);
		}
		this.stopStartTimes = startTimes;
		this.stopEndTimes = endTimes;
		this.stopPrefixDurations = prefix;
	}

	private computeSegmentTimes(): number[] {
		const times: number[] = [this.offset];

		for (let i = 1; i < this.bpmChanges.length; i++) {
			const prevBPM = this.bpmChanges[i - 1];
			const currBPM = this.bpmChanges[i];
			if (!prevBPM || !currBPM) {
				times.push(times[i - 1] ?? this.offset);
				continue;
			}

			const beatDelta = currBPM.beat - prevBPM.beat;
			const secondsPerBeat = 60 / prevBPM.bpm;
			const prevTime = times[i - 1] ?? this.offset;
			times.push(prevTime + beatDelta * secondsPerBeat);
		}

		return times;
	}

	private findBpmSegmentIndex(beat: number): number {
		for (let i = this.bpmChanges.length - 1; i >= 0; i--) {
			const change = this.bpmChanges[i];
			if (change && beat >= change.beat) {
				return i;
			}
		}
		return 0;
	}

	/**
	 * Time on the musical timeline (stops excluded) at a beat.
	 */
	private musicalTimeAtBeat(beat: number): number {
		const segmentIndex = this.findBpmSegmentIndex(beat);
		const segment = this.bpmChanges[segmentIndex];
		if (!segment) return this.offset;

		const beatDelta = beat - segment.beat;
		const secondsPerBeat = 60 / segment.bpm;
		const segmentTime = this.segmentTimes[segmentIndex] ?? this.offset;

		return segmentTime + beatDelta * secondsPerBeat;
	}

	private cumulativeStopDurationBeforeBeat(beat: number): number {
		// Stops are sorted; sum durations for all stops strictly before the beat.
		// A note on a stop's beat is played when the stop begins.
		let total = 0;
		for (const stop of this.stops) {
			if (stop.beat < beat) {
				total += stop.duration;
			} else {
				break;
			}
		}
		return total;
	}

	/**
	 * Convert a beat position to audio time in seconds, accounting for stops.
	 * This is the moment the note should be played in the audio.
	 */
	beatToTime(beat: number): number {
		if (!Number.isFinite(beat)) return this.offset;
		return this.musicalTimeAtBeat(beat) + this.cumulativeStopDurationBeforeBeat(beat);
	}

	/**
	 * Alias of {@link beatToTime}; use this for hit detection and miss detection.
	 */
	getAudioTimeAtBeat(beat: number): number {
		return this.beatToTime(beat);
	}

	/**
	 * Index of the last stop whose start time is <= `time`, or -1 when the time
	 * is before every stop. Because stops are sequential and non-overlapping,
	 * this is the only stop that can contain `time`.
	 */
	private findLastStopIndexAtOrBefore(time: number): number {
		let low = 0;
		let high = this.stopStartTimes.length - 1;
		let result = -1;

		while (low <= high) {
			const mid = (low + high) >> 1;
			const start = this.stopStartTimes[mid];
			if (start !== undefined && start <= time) {
				result = mid;
				low = mid + 1;
			} else {
				high = mid - 1;
			}
		}

		return result;
	}

	/**
	 * Convert audio time to beat position.
	 * Accounts for stops (during a stop, beat stays frozen).
	 */
	timeToBeat(time: number): number {
		if (!Number.isFinite(time)) return 0;

		const stopIndex = this.findLastStopIndexAtOrBefore(time);
		if (stopIndex >= 0) {
			const start = this.stopStartTimes[stopIndex];
			const end = this.stopEndTimes[stopIndex];
			const stop = this.stops[stopIndex];
			if (stop && start !== undefined && end !== undefined && time < end) {
				// Currently in a stop - return the stop beat.
				return stop.beat;
			}
		}

		// Everything before `time` that was spent in completed stops.
		const elapsedStopTime = stopIndex >= 0 ? (this.stopPrefixDurations[stopIndex] ?? 0) : 0;
		const adjustedTime = time - elapsedStopTime;

		let segmentIndex = 0;
		for (let i = this.segmentTimes.length - 1; i >= 0; i--) {
			const segmentTime = this.segmentTimes[i];
			if (segmentTime !== undefined && adjustedTime >= segmentTime) {
				segmentIndex = i;
				break;
			}
		}

		const segment = this.bpmChanges[segmentIndex];
		const segmentTime = this.segmentTimes[segmentIndex];
		if (!segment || segmentTime === undefined) return 0;

		const timeDelta = adjustedTime - segmentTime;
		const beatsPerSecond = segment.bpm / 60;

		return segment.beat + timeDelta * beatsPerSecond;
	}

	/**
	 * Get the BPM at a given beat position.
	 */
	getBpmAtBeat(beat: number): number {
		for (let i = this.bpmChanges.length - 1; i >= 0; i--) {
			const change = this.bpmChanges[i];
			if (change && beat >= change.beat) {
				return change.bpm;
			}
		}
		return this.bpmChanges[0]?.bpm ?? 120;
	}

	/**
	 * Check if the given time is during a stop.
	 */
	isDuringStop(time: number): boolean {
		if (!Number.isFinite(time)) return false;
		const stopIndex = this.findLastStopIndexAtOrBefore(time);
		if (stopIndex < 0) return false;
		const end = this.stopEndTimes[stopIndex];
		return end !== undefined && time < end;
	}

	/**
	 * Get the total stop time that has elapsed by a given time.
	 */
	getElapsedStopTime(time: number): number {
		if (!Number.isFinite(time)) return 0;

		const stopIndex = this.findLastStopIndexAtOrBefore(time);
		if (stopIndex < 0) return 0;

		const start = this.stopStartTimes[stopIndex];
		const end = this.stopEndTimes[stopIndex];
		if (start === undefined || end === undefined) return 0;

		if (time < end) {
			const beforeThisStop = stopIndex > 0 ? (this.stopPrefixDurations[stopIndex - 1] ?? 0) : 0;
			return beforeThisStop + (time - start);
		}

		return this.stopPrefixDurations[stopIndex] ?? 0;
	}

	/**
	 * Build an engine directly from a resolved difficulty timeline.
	 * Prefer this when starting a chart so the difficulty's own #BPMS/#STOPS/
	 * #OFFSET overrides are guaranteed to be the ones that run.
	 */
	static forDifficulty(chart: Chart, difficulty?: ChartDifficulty | null): TimingEngine {
		const timeline = resolveEffectiveTimeline(chart, difficulty);
		return new TimingEngine([...timeline.bpmChanges], [...timeline.stops], timeline.offset);
	}

	/**
	 * Snapshot of the effective timeline this engine was built from.
	 */
	getTimeline(): { bpmChanges: readonly BPMChange[]; stops: readonly Stop[]; offset: number } {
		return {
			bpmChanges: this.bpmChanges,
			stops: this.stops,
			offset: this.offset,
		};
	}
}
