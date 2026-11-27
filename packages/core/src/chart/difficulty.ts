import type { Chart, ChartDifficulty, DifficultyName } from "../chart/model";

/**
 * Aliases used by SM/SSC files and the UI for the canonical difficulty names.
 */
const DIFFICULTY_ALIASES: Record<string, DifficultyName> = {
	beginner: "Beginner",
	novice: "Beginner",
	easy: "Easy",
	basic: "Easy",
	light: "Easy",
	medium: "Medium",
	normal: "Medium",
	another: "Medium",
	trick: "Medium",
	difficult: "Hard",
	hard: "Hard",
	heavy: "Hard",
	maniac: "Hard",
	challenge: "Challenge",
	expert: "Challenge",
	oni: "Challenge",
	edit: "Edit",
};

function normalizeDifficultyName(name: string): DifficultyName | undefined {
	return DIFFICULTY_ALIASES[name.trim().toLowerCase()];
}

/**
 * Find the chart difficulty to run for a requested name, with deterministic
 * fallbacks so a missing/renamed difficulty never aborts a game:
 *
 * 1. exact name match
 * 2. alias/normalized name match
 * 3. difficulty with the closest meter (ties resolve to the earlier entry)
 * 4. the first difficulty in the chart
 *
 * Returns undefined only when the chart has no difficulties at all.
 */
export function selectDifficulty(
	chart: Chart,
	requestedName?: string | null,
	requestedMeter?: number | null,
): ChartDifficulty | undefined {
	const difficulties = chart.difficulties ?? [];
	if (difficulties.length === 0) return undefined;

	const name = requestedName?.trim();
	if (name) {
		const exact = difficulties.find((d) => d.name === name);
		if (exact) return exact;

		const normalized = normalizeDifficultyName(name);
		if (normalized) {
			const byAlias = difficulties.find((d) => d.name === normalized);
			if (byAlias) return byAlias;
		}

		const caseInsensitive = difficulties.find((d) => d.name.toLowerCase() === name.toLowerCase());
		if (caseInsensitive) return caseInsensitive;
	}

	const targetMeter = typeof requestedMeter === "number" && Number.isFinite(requestedMeter) ? requestedMeter : null;
	if (targetMeter !== null) {
		let best = difficulties[0];
		let bestDistance = Number.POSITIVE_INFINITY;
		for (const difficulty of difficulties) {
			const distance = Math.abs(difficulty.meter - targetMeter);
			if (distance < bestDistance) {
				best = difficulty;
				bestDistance = distance;
			}
		}
		if (best) return best;
	}

	return difficulties[0];
}
