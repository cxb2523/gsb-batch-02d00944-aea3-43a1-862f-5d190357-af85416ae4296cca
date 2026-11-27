import { JSONParseError, parseJSON } from "./formats/json";
import { SMParseError, parseSM } from "./formats/sm";
import type { Chart } from "./model";

type ChartFormat = "sm" | "ssc" | "json";

export class ChartLoadError extends Error {
	constructor(
		message: string,
		public readonly cause?: Error,
	) {
		super(message);
		this.name = "ChartLoadError";
	}
}

export function detectFormat(filename: string): ChartFormat {
	const ext = filename.toLowerCase().split(".").pop();
	switch (ext) {
		case "sm":
			return "sm";
		case "ssc":
			return "ssc";
		case "json":
			return "json";
		default:
			throw new ChartLoadError(`Unknown chart format: .${ext}`);
	}
}

function parseChart(content: string, format: ChartFormat): Chart {
	switch (format) {
		case "sm":
		case "ssc":
			return parseSM(content);
		case "json":
			return parseJSON(content);
	}
}

export function loadChart(content: string, filename: string): Chart {
	const format = detectFormat(filename);
	try {
		return parseChart(content, format);
	} catch (error) {
		if (error instanceof SMParseError || error instanceof JSONParseError) {
			throw new ChartLoadError(`Failed to load ${filename}: ${error.message}`, error);
		}
		throw error;
	}
}

export interface SafeChartLoadResult {
	chart: Chart | null;
	error: ChartLoadError | null;
}

/**
 * Load a chart without throwing. Returns a deterministic result so callers can
 * fall back (e.g. continue with defaults) when a file is missing or malformed,
 * instead of dealing with a thrown error mid-flow.
 */
export function tryLoadChart(content: string, filename: string): SafeChartLoadResult {
	try {
		return { chart: loadChart(content, filename), error: null };
	} catch (error) {
		const wrapped =
			error instanceof ChartLoadError
				? error
				: new ChartLoadError(
						`Failed to load ${filename}: ${error instanceof Error ? error.message : String(error)}`,
						error instanceof Error ? error : undefined,
					);
		return { chart: null, error: wrapped };
	}
}

export { SMParseError, JSONParseError };
