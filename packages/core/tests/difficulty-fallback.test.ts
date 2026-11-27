import { describe, expect, it } from "vitest";
import { selectDifficulty } from "../src/chart/difficulty";
import { ChartLoadError, tryLoadChart } from "../src/chart/loader";
import type { Chart, ChartDifficulty } from "../src/chart/model";

function makeChart(difficulties: ChartDifficulty[]): Chart {
	return {
		metadata: { title: "Test", artist: "Test" },
		bpmChanges: [{ beat: 0, bpm: 120 }],
		difficulties,
	};
}

const easy: ChartDifficulty = { name: "Easy", meter: 3, notes: [] };
const medium: ChartDifficulty = { name: "Medium", meter: 5, notes: [] };
const hard: ChartDifficulty = { name: "Hard", meter: 7, notes: [] };

describe("selectDifficulty fallbacks", () => {
	it("prefers an exact name match", () => {
		const chart = makeChart([easy, medium, hard]);
		expect(selectDifficulty(chart, "Hard")).toBe(hard);
	});

	it("matches normalized aliases", () => {
		const chart = makeChart([easy, medium, hard]);
		expect(selectDifficulty(chart, "heavy")).toBe(hard);
		expect(selectDifficulty(chart, "basic")).toBe(easy);
		// "expert" normalizes to Challenge, which this chart lacks: falls back.
		expect(selectDifficulty(chart, "expert")).toBe(easy);
	});

	it("matches case-insensitively", () => {
		const chart = makeChart([easy, medium, hard]);
		expect(selectDifficulty(chart, "MEDIUM")).toBe(medium);
	});

	it("falls back to the closest meter when the name is unknown", () => {
		const chart = makeChart([easy, medium, hard]);
		expect(selectDifficulty(chart, "Unknown", 7)).toBe(hard);
		expect(selectDifficulty(chart, "Unknown", 1)).toBe(easy);
		// Meter 4 is equidistant from Easy(3) and Medium(5); ties pick the
		// earlier entry deterministically.
		expect(selectDifficulty(chart, "Unknown", 4)).toBe(easy);
	});

	it("falls back to the first difficulty when no name or meter matches", () => {
		const chart = makeChart([medium, hard]);
		expect(selectDifficulty(chart, null, null)).toBe(medium);
		expect(selectDifficulty(chart, "Nope", Number.NaN)).toBe(medium);
	});

	it("returns undefined only for a chart with no difficulties", () => {
		expect(selectDifficulty(makeChart([]), "Hard")).toBeUndefined();
	});
});

describe("tryLoadChart deterministic fallback", () => {
	const minimalSm = `
#TITLE:Fallback;
#ARTIST:Test;
#BPMS:0=120;
#NOTES:
     dance-single:
     :
     Medium:
     5:
     :
1000
;
`;

	it("loads a valid chart without error", () => {
		const result = tryLoadChart(minimalSm, "song.sm");
		expect(result.error).toBeNull();
		expect(result.chart?.metadata.title).toBe("Fallback");
	});

	it("returns an error result instead of throwing for a malformed chart", () => {
		const result = tryLoadChart("not a chart", "song.sm");
		expect(result.chart).toBeNull();
		expect(result.error).toBeInstanceOf(ChartLoadError);
	});

	it("returns an error result for an unknown extension", () => {
		const result = tryLoadChart(minimalSm, "song.txt");
		expect(result.chart).toBeNull();
		expect(result.error?.message).toContain("Unknown chart format");
	});

	it("returns an error result for invalid JSON", () => {
		const result = tryLoadChart("{ nope", "song.json");
		expect(result.chart).toBeNull();
		expect(result.error).toBeInstanceOf(ChartLoadError);
	});

	it("still throws from loadChart itself (contract unchanged)", async () => {
		const { loadChart } = await import("../src/chart/loader");
		expect(() => loadChart("not a chart", "song.sm")).toThrow(ChartLoadError);
	});
});
