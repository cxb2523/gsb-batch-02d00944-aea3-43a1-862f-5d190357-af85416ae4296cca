import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSM } from "../src/chart/formats/sm";
import type { Chart, ChartDifficulty } from "../src/chart/model";
import { Conductor, type ConductorConfig, VirtualTimeProvider } from "../src/conductor/conductor";
import { resolveEffectiveTimeline } from "../src/timing/effective";
import { TimingEngine } from "../src/timing/engine";

function chartFromSsc(content: string): Chart {
	return parseSM(content);
}

function difficulty(chart: Chart, name: string): ChartDifficulty {
	const found = chart.difficulties.find((d) => d.name === name);
	if (!found) throw new Error(`Missing difficulty ${name}`);
	return found;
}

describe("SSC per-difficulty timing overrides", () => {
	const fixture = readFileSync(
		join(__dirname, "../../../tests/fixtures/ssc-samples/test-per-chart-timing.ssc"),
		"utf-8",
	);

	describe("parsing", () => {
		it("keeps file-level timing free of per-difficulty tags", () => {
			const chart = chartFromSsc(fixture);

			// The file header says 150 BPM, offset -0.05, no stops.
			expect(chart.bpmChanges).toEqual([{ beat: 0, bpm: 150 }]);
			expect(chart.offset).toBe(-0.05);
			expect(chart.stops).toEqual([]);
		});

		it("stores overrides only on the difficulty that declares them", () => {
			const chart = chartFromSsc(fixture);

			const easy = difficulty(chart, "Easy");
			expect(easy.bpmChanges).toBeUndefined();
			expect(easy.stops).toBeUndefined();
			expect(easy.offset).toBeUndefined();

			const medium = difficulty(chart, "Medium");
			expect(medium.bpmChanges).toEqual([{ beat: 0, bpm: 180 }]);
			expect(medium.stops).toBeUndefined();
			expect(medium.offset).toBeUndefined();

			const hard = difficulty(chart, "Hard");
			expect(hard.bpmChanges).toBeUndefined();
			expect(hard.stops).toEqual([
				{ beat: 4, duration: 0.25 },
				{ beat: 8, duration: 0.5 },
			]);
			expect(hard.offset).toBe(0.025);

			const challenge = difficulty(chart, "Challenge");
			expect(challenge.bpmChanges?.map((b) => b.bpm)).toEqual([150, 75, 300, 150]);
			expect(challenge.stops).toEqual([{ beat: 2, duration: 0.1 }]);
			expect(challenge.offset).toBe(0);
		});

		it("treats an invalid BPM/offset override as absent so the file level applies", () => {
			const chart = chartFromSsc(`
#TITLE:Fallback;
#ARTIST:Test;
#BPMS:0=140;
#OFFSET:-0.2;
#STOPS:4=0.5;

#NOTEDATA:;
#STEPSTYPE:dance-single;
#DIFFICULTY:Medium;
#METER:5;
#BPMS:not-a-bpm;
#OFFSET:not-a-number;
#NOTES:
1000
0000
0000
0000
;
`);
			const medium = difficulty(chart, "Medium");
			expect(medium.bpmChanges).toBeUndefined();
			expect(medium.stops).toBeUndefined();
			expect(medium.offset).toBeUndefined();

			const timeline = resolveEffectiveTimeline(chart, medium);
			expect(timeline.bpmChanges).toEqual([{ beat: 0, bpm: 140 }]);
			expect(timeline.stops).toEqual([{ beat: 4, duration: 0.5 }]);
			expect(timeline.offset).toBe(-0.2);
			expect(timeline.sources).toEqual({ bpmChanges: "chart", stops: "chart", offset: "chart" });
		});

		it("honors an explicit empty #STOPS override instead of inheriting file stops", () => {
			const chart = chartFromSsc(`
#TITLE:Empty Stops;
#ARTIST:Test;
#BPMS:0=150;
#STOPS:4=0.5;

#NOTEDATA:;
#STEPSTYPE:dance-single;
#DIFFICULTY:Hard;
#METER:7;
#STOPS:;
#NOTES:
1000
0000
0000
0000
;
`);
			const hard = difficulty(chart, "Hard");
			expect(hard.stops).toEqual([]);

			const timeline = resolveEffectiveTimeline(chart, hard);
			expect(timeline.stops).toEqual([]);
			expect(timeline.sources.stops).toBe("difficulty");
		});

		it("inherits file-level stops when the difficulty has no #STOPS tag", () => {
			const chart = chartFromSsc(`
#TITLE:No Stops Tag;
#ARTIST:Test;
#BPMS:0=150;
#STOPS:4=0.5;

#NOTEDATA:;
#STEPSTYPE:dance-single;
#DIFFICULTY:Hard;
#METER:7;
#NOTES:
1000
0000
0000
0000
;
`);
			const hard = difficulty(chart, "Hard");
			expect(hard.stops).toBeUndefined();

			const timeline = resolveEffectiveTimeline(chart, hard);
			expect(timeline.stops).toEqual([{ beat: 4, duration: 0.5 }]);
			expect(timeline.sources.stops).toBe("chart");
		});
	});

	describe("resolveEffectiveTimeline", () => {
		it("applies difficulty overrides per field", () => {
			const chart = chartFromSsc(fixture);

			const hard = resolveEffectiveTimeline(chart, difficulty(chart, "Hard"));
			expect(hard.bpmChanges).toEqual([{ beat: 0, bpm: 150 }]);
			expect(hard.stops).toEqual([
				{ beat: 4, duration: 0.25 },
				{ beat: 8, duration: 0.5 },
			]);
			expect(hard.offset).toBe(0.025);
			expect(hard.sources).toEqual({ bpmChanges: "chart", stops: "difficulty", offset: "difficulty" });

			const medium = resolveEffectiveTimeline(chart, difficulty(chart, "Medium"));
			expect(medium.bpmChanges).toEqual([{ beat: 0, bpm: 180 }]);
			expect(medium.stops).toEqual([]);
			expect(medium.offset).toBe(-0.05);
			expect(medium.sources).toEqual({ bpmChanges: "difficulty", stops: "default", offset: "chart" });
		});

		it("is independent per difficulty (no cross-contamination)", () => {
			const chart = chartFromSsc(fixture);
			const easy = resolveEffectiveTimeline(chart, difficulty(chart, "Easy"));
			const challenge = resolveEffectiveTimeline(chart, difficulty(chart, "Challenge"));
			const hard = resolveEffectiveTimeline(chart, difficulty(chart, "Hard"));

			expect(easy.bpmChanges).toEqual([{ beat: 0, bpm: 150 }]);
			expect(easy.stops).toEqual([]);
			expect(easy.offset).toBe(-0.05);

			expect(challenge.bpmChanges.map((b) => b.bpm)).toEqual([150, 75, 300, 150]);
			expect(challenge.stops).toEqual([{ beat: 2, duration: 0.1 }]);
			expect(challenge.offset).toBe(0);

			expect(hard.bpmChanges).toEqual([{ beat: 0, bpm: 150 }]);
			expect(hard.stops).toHaveLength(2);
		});

		it("falls back to BPM 120 and offset 0 when neither chart nor difficulty provides values", () => {
			const chart: Chart = {
				metadata: { title: "No timing", artist: "Test" },
				bpmChanges: [],
				offset: undefined as unknown as number,
				difficulties: [{ name: "Medium", meter: 5, notes: [] }],
			};

			const timeline = resolveEffectiveTimeline(chart, chart.difficulties[0]);
			expect(timeline.bpmChanges).toEqual([{ beat: 0, bpm: 120 }]);
			expect(timeline.stops).toEqual([]);
			expect(timeline.offset).toBe(0);
			expect(timeline.sources).toEqual({ bpmChanges: "default", stops: "default", offset: "default" });
		});

		it("does not mutate the input chart or difficulty", () => {
			const chart = chartFromSsc(fixture);
			const medium = difficulty(chart, "Medium");
			const before = JSON.stringify({ chart, medium });
			resolveEffectiveTimeline(chart, medium);
			expect(JSON.stringify({ chart, medium })).toBe(before);
		});
	});

	describe("TimingEngine built from a difficulty timeline", () => {
		it("uses the difficulty's BPM", () => {
			const chart = chartFromSsc(fixture);
			const engine = TimingEngine.forDifficulty(chart, difficulty(chart, "Medium"));

			// 180 BPM, chart offset -0.05
			expect(engine.getBpmAtBeat(0)).toBe(180);
			expect(engine.beatToTime(0)).toBeCloseTo(-0.05, 10);
			expect(engine.beatToTime(1)).toBeCloseTo(-0.05 + 60 / 180, 10);
		});

		it("applies the difficulty's stops", () => {
			const chart = chartFromSsc(fixture);
			const engine = TimingEngine.forDifficulty(chart, difficulty(chart, "Hard"));

			// 150 BPM, offset 0.025, stop at beat 4 for 0.25s
			const beat4 = 0.025 + (4 * 60) / 150;
			expect(engine.beatToTime(4)).toBeCloseTo(beat4, 10);
			expect(engine.beatToTime(5)).toBeCloseTo(beat4 + 0.25 + 60 / 150, 10);
			expect(engine.isDuringStop(beat4 + 0.1)).toBe(true);
			expect(engine.timeToBeat(beat4 + 0.1)).toBe(4);
		});
	});

	describe("beat <-> time inverse", () => {
		const scenarios: {
			name: string;
			bpm: { beat: number; bpm: number }[];
			stops: { beat: number; duration: number }[];
			offset: number;
		}[] = [
			{
				name: "negative offset with stops and BPM changes",
				bpm: [
					{ beat: 0, bpm: 150 },
					{ beat: 4, bpm: 75 },
					{ beat: 8, bpm: 300 },
					{ beat: 12, bpm: 150 },
				],
				stops: [
					{ beat: 2, duration: 0.1 },
					{ beat: 6, duration: 0.75 },
					{ beat: 10, duration: 0.3 },
				],
				offset: -0.432,
			},
			{
				name: "stop on beat 0 with negative offset",
				bpm: [{ beat: 0, bpm: 120 }],
				stops: [{ beat: 0, duration: 0.5 }],
				offset: -1.25,
			},
			{
				name: "multiple stops on the same beat",
				bpm: [{ beat: 0, bpm: 90 }],
				stops: [
					{ beat: 3, duration: 0.2 },
					{ beat: 3, duration: 0.4 },
				],
				offset: -0.1,
			},
			{
				name: "no stops, positive offset",
				bpm: [{ beat: 0, bpm: 60 }],
				stops: [],
				offset: 0.75,
			},
		];

		for (const scenario of scenarios) {
			it(scenario.name, () => {
				const engine = new TimingEngine(scenario.bpm, scenario.stops, scenario.offset);

				for (let beat = 0; beat <= 20; beat += 0.125) {
					const time = engine.getAudioTimeAtBeat(beat);
					const roundTrip = engine.timeToBeat(time);
					expect(Math.abs(roundTrip - beat)).toBeLessThan(1e-9);
				}
			});
		}

		it("negative offset keeps beat 0 before the audio start and inverts", () => {
			const engine = new TimingEngine([{ beat: 0, bpm: 120 }], [{ beat: 4, duration: 0.5 }], -0.25);

			expect(engine.beatToTime(0)).toBeCloseTo(-0.25, 10);
			expect(engine.timeToBeat(-0.25)).toBeCloseTo(0, 10);

			for (const beat of [0, 0.5, 1, 3.99, 4, 4.01, 10]) {
				expect(engine.timeToBeat(engine.getAudioTimeAtBeat(beat))).toBeCloseTo(beat, 9);
			}
		});
	});
});

describe("Conductor per-difficulty timelines", () => {
	const chart = chartFromSsc(
		readFileSync(join(__dirname, "../../../tests/fixtures/ssc-samples/test-per-chart-timing.ssc"), "utf-8"),
	);

	const note = { beat: 4, column: 0, noteType: "tap" as const };

	function makeConductor(difficultyName: string): { conductor: Conductor; time: VirtualTimeProvider } {
		const time = new VirtualTimeProvider();
		const conductor = new Conductor({
			chart,
			difficulty: difficulty(chart, difficultyName),
			notes: [note],
			timeProvider: time,
		});
		return { conductor, time };
	}

	it("builds from the difficulty's effective timeline", () => {
		const { conductor } = makeConductor("Hard");
		const timeline = conductor.getTimeline();

		expect(timeline.offset).toBe(0.025);
		expect(timeline.stops).toEqual([
			{ beat: 4, duration: 0.25 },
			{ beat: 8, duration: 0.5 },
		]);
		expect(timeline.bpmChanges).toEqual([{ beat: 0, bpm: 150 }]);
	});

	it("judges a note on a stopped beat at the stop's start time", () => {
		const { conductor, time } = makeConductor("Hard");
		conductor.start();

		// beat 4 at 150 BPM from 0.025, note plays when the stop begins.
		const noteTime = 0.025 + (4 * 60) / 150;
		time.setTime(noteTime);

		const result = conductor.handleInput(0);
		expect(result?.judgment).toBe("marvelous");
		expect(result?.beat).toBe(4);
	});

	it("rebuilds the timeline when switching difficulties instead of reusing it", () => {
		const { conductor, time } = makeConductor("Medium");
		expect(conductor.getTimeline().bpmChanges).toEqual([{ beat: 0, bpm: 180 }]);

		conductor.rebuildTimeline(chart, difficulty(chart, "Hard"));

		const timeline = conductor.getTimeline();
		expect(timeline.bpmChanges).toEqual([{ beat: 0, bpm: 150 }]);
		expect(timeline.offset).toBe(0.025);
		expect(timeline.stops).toHaveLength(2);

		// Note state and score are reset for the new run.
		conductor.start();
		const noteTime = 0.025 + (4 * 60) / 150;
		time.setTime(noteTime);
		expect(conductor.handleInput(0)?.judgment).toBe("marvelous");
		expect(conductor.finalize().judgments.marvelous).toBe(1);
	});

	it("does not carry over judged notes or combo across a rebuild", () => {
		const { conductor, time } = makeConductor("Hard");
		conductor.start();
		time.setTime(0.025 + (4 * 60) / 150);
		expect(conductor.handleInput(0)).not.toBeNull();
		expect(conductor.getCombo()).toBe(1);

		conductor.rebuildTimeline(chart, difficulty(chart, "Easy"));

		// Easy uses the file-level timeline (150 BPM, -0.05s, no stops).
		const timeline = conductor.getTimeline();
		expect(timeline.offset).toBe(-0.05);
		expect(timeline.stops).toEqual([]);
		expect(conductor.getCombo()).toBe(0);
		expect(conductor.isComplete()).toBe(false);
	});

	it("keeps two conductors on the same chart independent", () => {
		const hard = makeConductor("Hard");
		const challenge = makeConductor("Challenge");

		expect(hard.conductor.getTimeline().stops).toEqual([
			{ beat: 4, duration: 0.25 },
			{ beat: 8, duration: 0.5 },
		]);
		expect(challenge.conductor.getTimeline().stops).toEqual([{ beat: 2, duration: 0.1 }]);
		expect(challenge.conductor.getTimeline().bpmChanges.map((b) => b.bpm)).toEqual([150, 75, 300, 150]);
	});

	it("accepts plain timing config unchanged (backward compatibility)", () => {
		const time = new VirtualTimeProvider();
		const config: ConductorConfig = {
			bpmChanges: [{ beat: 0, bpm: 120 }],
			stops: [],
			offset: 0,
			notes: [note],
			timeProvider: time,
		};
		const conductor = new Conductor(config);
		conductor.start();
		time.setTime(2);
		expect(conductor.handleInput(0)?.judgment).toBe("marvelous");
	});
});
