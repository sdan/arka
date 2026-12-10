import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveRunLimits } from "../src/limits.ts";

test("CLI limits override defaults while preserving other limits", () => {
	const defaults = { minutesPerGeneration: 12, maxGenerations: 6, totalMinutes: 80 };
	assert.deepEqual(resolveRunLimits(defaults, { minutesPerGeneration: "3", maxGenerations: "2" }), {
		minutesPerGeneration: 3, maxGenerations: 2, totalMinutes: 80,
	});
	assert.deepEqual(resolveRunLimits(defaults), defaults);
});

test("invalid budgets cannot silently disable the run limits", () => {
	for (const value of ["NaN", "Infinity", "-1", "0"]) {
		assert.throws(() => resolveRunLimits(undefined, { minutesPerGeneration: value }), /gen-minutes/);
		assert.throws(() => resolveRunLimits(undefined, { totalMinutes: value }), /total-minutes/);
	}
	assert.throws(() => resolveRunLimits(undefined, { minutesPerGeneration: "1000000" }), /timer limit/);
	assert.throws(() => resolveRunLimits(undefined, { totalMinutes: "1e308" }), /total-minutes/);
	for (const value of ["NaN", "Infinity", "-1", "1.5", "9007199254740992"]) {
		assert.throws(() => resolveRunLimits(undefined, { maxGenerations: value }), /max-generations/);
	}
	assert.throws(() => resolveRunLimits({ minutesPerGeneration: 90, maxGenerations: NaN, totalMinutes: 360 }), /max-generations/);
	assert.equal(resolveRunLimits(undefined, { maxGenerations: "0" }).maxGenerations, 0);
});
