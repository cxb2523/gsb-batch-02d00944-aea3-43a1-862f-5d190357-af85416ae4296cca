import { parseSM } from "@stepfever/core";
import { describe, expect, it } from "vitest";
import { BrowserConductor } from "../src/engine/Conductor";

const SSC = `
#TITLE:Timing Test;
#ARTIST:Tester;
#BPMS:0=150;
#OFFSET:-0.120;
#STOPS:;

//---------------dance-single - Easy (file-level timing) ----------------
#NOTEDATA:;
#STEPSTYPE:dance-single;
#DIFFICULTY:Easy;
#METER:3;
#NOTES:
1000
0000
0000
0000
;

//---------------dance-single - Medium (overrides BPM only) ----------------
#NOTEDATA:;
#STEPSTYPE:dance-single;
#DIFFICULTY:Medium;
#METER:5;
#BPMS:0=180;
#NOTES:
1000
0000
0000
0000
;

//---------------dance-single - Hard (overrides stops and offset) ----------------
#NOTEDATA:;
#STEPSTYPE:dance-single;
#DIFFICULTY:Hard;
#METER:7;
#STOPS:4=0.500;
#OFFSET:0.080;
#NOTES:
1000
0100
0010
0001
;
`;

function makeConductor(difficultyName: string, globalOffset = 0, songOffset = 0): BrowserConductor {
	const chart = parseSM(SSC);
	const difficulty = chart.difficulties.find((d) => d.name === difficultyName);
	if (!difficulty) throw new Error(`Missing ${difficultyName}`);
	return new BrowserConductor(chart, difficulty, globalOffset, null, songOffset);
}

describe("BrowserConductor per-difficulty timeline", () => {
	it("runs Easy on the file-level timeline", () => {
		const conductor = makeConductor("Easy");
		const timeline = conductor.getTimeline();
		expect(timeline.bpmChanges).toEqual([{ beat: 0, bpm: 150 }]);
		expect(timeline.stops).toEqual([]);
		expect(timeline.offset).toBe(-0.12);
	});

	it("runs Medium on its own BPM override with the file offset", () => {
		const conductor = makeConductor("Medium");
		const timeline = conductor.getTimeline();
		expect(timeline.bpmChanges).toEqual([{ beat: 0, bpm: 180 }]);
		expect(timeline.stops).toEqual([]);
		expect(timeline.offset).toBe(-0.12);
	});

	it("runs Hard on its own stops and offset", () => {
		const conductor = makeConductor("Hard");
		const timeline = conductor.getTimeline();
		// BPM falls back to the file level, stops/offset come from the chart.
		expect(timeline.bpmChanges).toEqual([{ beat: 0, bpm: 150 }]);
		expect(timeline.stops).toEqual([{ beat: 4, duration: 0.5 }]);
		expect(timeline.offset).toBe(0.08);
	});

	it("layers the user's global and per-play offsets on top of the chart offset", () => {
		const conductor = makeConductor("Hard", 0.02, 0.01);
		expect(conductor.getTimeline().offset).toBeCloseTo(0.11, 10);
	});

	it("rebuilds the timeline when switching difficulties", () => {
		const conductor = makeConductor("Medium");
		expect(conductor.getTimeline().bpmChanges).toEqual([{ beat: 0, bpm: 180 }]);
		expect(conductor.getDifficulty()?.name).toBe("Medium");

		const chart = parseSM(SSC);
		const hard = chart.difficulties.find((d) => d.name === "Hard");
		if (!hard) throw new Error("Missing Hard");
		conductor.useDifficulty(hard);

		const timeline = conductor.getTimeline();
		expect(timeline.bpmChanges).toEqual([{ beat: 0, bpm: 150 }]);
		expect(timeline.stops).toEqual([{ beat: 4, duration: 0.5 }]);
		expect(timeline.offset).toBe(0.08);
		expect(conductor.getDifficulty()?.name).toBe("Hard");
	});

	it("does not let a previous difficulty's stops leak into the next one", () => {
		const conductor = makeConductor("Hard");
		expect(conductor.getTimeline().stops).toHaveLength(1);

		const chart = parseSM(SSC);
		const easy = chart.difficulties.find((d) => d.name === "Easy");
		if (!easy) throw new Error("Missing Easy");
		conductor.useDifficulty(easy);

		expect(conductor.getTimeline().stops).toEqual([]);
		expect(conductor.getTimeline().offset).toBe(-0.12);
	});

	it("keeps beat/time conversions invertible with stops and a negative offset", () => {
		const conductor = makeConductor("Hard");
		// Hard is 150 BPM with an offset of +0.08, so use a negative-offset run too.
		const negative = makeConductor("Easy");
		for (const beat of [0, 0.5, 4, 4.25, 8]) {
			expect(Math.abs(negative.timeToBeat(negative.beatToTime(beat)) - beat)).toBeLessThan(1e-9);
		}

		const hardChart = parseSM(SSC);
		const hard = hardChart.difficulties.find((d) => d.name === "Hard");
		if (!hard) throw new Error("Missing Hard");
		hard.offset = -0.3;
		const negativeWithStops = new BrowserConductor(hardChart, hard);
		for (const beat of [0, 4, 4.5, 9]) {
			expect(Math.abs(negativeWithStops.timeToBeat(negativeWithStops.beatToTime(beat)) - beat)).toBeLessThan(1e-9);
		}
		expect(conductor.getTimeline().offset).toBe(0.08);
	});
});
