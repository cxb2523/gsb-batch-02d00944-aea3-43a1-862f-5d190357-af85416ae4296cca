import { AudioTimeProvider, Conductor as CoreConductor, resolveEffectiveTimeline } from "@stepfever/core";
import type { Chart, ChartDifficulty, SpeedModifier } from "@stepfever/core";
import * as Tone from "tone";

/**
 * Browser-specific Conductor that uses Tone.js for audio timing.
 *
 * The timeline is resolved per difficulty: a difficulty's own #BPMS/#STOPS/
 * #OFFSET override the file-level values, and anything missing falls back to
 * the file level and then to the core defaults (BPM 120, offset 0).
 *
 * The user's global latency and per-play song offset are layered on top of the
 * resolved chart offset. They are kept here (not merged into the chart data) so
 * switching difficulty always recomputes from that difficulty's own timeline.
 */
export class BrowserConductor extends CoreConductor {
	private readonly toneStartRef: { value: number };
	private chart: Chart;
	private difficulty: ChartDifficulty | null;
	private readonly globalOffset: number;
	private readonly songOffset: number;

	constructor(
		chart: Chart,
		difficulty: ChartDifficulty | null,
		globalOffset = 0,
		speedModifier: SpeedModifier | null = null,
		songOffset = 0,
	) {
		// Use a reference object to avoid accessing 'this' before super()
		const toneStartRef = { value: 0 };
		const timeProvider = new AudioTimeProvider(() => Tone.now() - toneStartRef.value);

		const timeline = resolveEffectiveTimeline(chart, difficulty);

		super({
			bpmChanges: timeline.bpmChanges,
			stops: timeline.stops,
			offset: timeline.offset + globalOffset + songOffset,
			notes: difficulty?.notes ?? [],
			timeProvider,
			globalOffset: 0, // Already folded into the resolved offset
			speedModifier,
		});

		this.toneStartRef = toneStartRef;
		this.chart = chart;
		this.difficulty = difficulty;
		this.globalOffset = globalOffset;
		this.songOffset = songOffset;
	}

	/**
	 * Rebuild the timing engine from a difficulty's effective timeline, layering
	 * the user's latency and per-play offsets back on. Note states and score are
	 * reset by the core rebuild.
	 */
	private applyDifficultyTimeline(difficulty: ChartDifficulty | null): void {
		const timeline = resolveEffectiveTimeline(this.chart, difficulty);
		super.rebuildTimeline(timeline.bpmChanges, timeline.stops, timeline.offset + this.globalOffset + this.songOffset, [
			...(difficulty?.notes ?? []),
		]);
	}

	/**
	 * Switch difficulty and rebuild the timeline. The previous difficulty's
	 * timing never carries over.
	 */
	useDifficulty(difficulty: ChartDifficulty | null): void {
		this.difficulty = difficulty;
		this.applyDifficultyTimeline(difficulty);
	}

	/**
	 * Replace the chart (e.g. after loading a new file) and rebuild.
	 */
	useChart(chart: Chart, difficulty: ChartDifficulty | null): void {
		this.chart = chart;
		this.difficulty = difficulty;
		this.applyDifficultyTimeline(difficulty);
	}

	/**
	 * Start playback, rebuilding the timeline from scratch first so a restart
	 * cannot reuse the previous run's cached segment/stop times.
	 */
	override start(): void {
		// Verify audio context is running
		if (Tone.context.state !== "running") {
			throw new Error("AudioContext must be running before starting Conductor");
		}
		this.applyDifficultyTimeline(this.difficulty);
		this.toneStartRef.value = Tone.now();
		super.start();
	}

	/**
	 * The difficulty currently driving this conductor's timeline.
	 */
	getDifficulty(): ChartDifficulty | null {
		return this.difficulty;
	}
}
