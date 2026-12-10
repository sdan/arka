export interface RunLimits {
	minutesPerGeneration: number;
	maxGenerations: number;
	totalMinutes: number;
}

export const DEFAULT_LIMITS: RunLimits = { minutesPerGeneration: 90, maxGenerations: 4, totalMinutes: 360 };

/** Reject invalid limits before starting a model or creating a run. */
export function resolveRunLimits(
	defaults: RunLimits = DEFAULT_LIMITS,
	overrides: Partial<Record<keyof RunLimits, string>> = {},
): RunLimits {
	const minutesPerGeneration = Number(overrides.minutesPerGeneration ?? defaults.minutesPerGeneration);
	const totalMinutes = Number(overrides.totalMinutes ?? defaults.totalMinutes);
	const maxGenerations = Number(overrides.maxGenerations ?? defaults.maxGenerations);
	if (!Number.isFinite(minutesPerGeneration) || minutesPerGeneration <= 0 || minutesPerGeneration * 60_000 > 2_147_483_647) {
		throw new Error("--gen-minutes must be positive and fit within the timer limit (about 24 days).");
	}
	if (!Number.isFinite(totalMinutes * 60_000) || totalMinutes <= 0) throw new Error("--total-minutes must be finite and positive when converted to milliseconds.");
	if (!Number.isSafeInteger(maxGenerations) || maxGenerations < 0) throw new Error("--max-generations must be a nonnegative integer.");
	return { minutesPerGeneration, maxGenerations, totalMinutes };
}
