// Shared fast-check arbitraries for the herdchestra3 property suite.
// Keep generators reusable, small, and shrink-friendly so counterexamples stay readable.
//
// Only host-agnostic generators live here: this package must stay free of
// imports into src/scope/ (or any other lite2-only tree) so a suite can be run
// in isolation.

import fc from "fast-check";

/** Tool names mixing host exec tools, inspector tools, free tools, and aliases. */
export const arbToolName = fc.oneof(
	fc.constantFrom(
		"read",
		"grep",
		"find",
		"ls",
		"edit",
		"apply_patch",
		"write",
		"bash",
		"python",
		"ask",
		"wait",
		"todo",
	),
	fc.string({ minLength: 1, maxLength: 12 }).filter((s) => s.trim().length > 0),
);

/** Non-negative integer tool budget map. */
export const arbBudgetMap = fc.dictionary(
	fc.constantFrom("read", "grep", "find", "ls", "edit", "apply_patch", "write", "bash", "python"),
	fc.integer({ min: 0, max: 20 }),
	{ maxKeys: 6 },
);

/** Adversarial numeric value (finite, zero, negative, NaN, +/-Infinity, non-number). */
export const arbWeirdNumber = fc.oneof(
	fc.double({ min: -1e6, max: 1e6, noNaN: false, noDefaultInfinity: false }),
	fc.integer({ min: -100, max: 1_000_000 }),
	fc.constantFrom(0, -0, NaN, Infinity, -Infinity, null, undefined, "123", {}),
);

/** Simple plain-object chat messages for transcript & fingerprint tests. */
export const arbSimpleMessage = fc.oneof(
	fc.record({
		role: fc.constant("user"),
		content: fc.string({ maxLength: 80 }),
		timestamp: fc.integer({ min: 1, max: 1_000_000 }),
	}),
	fc.record({
		role: fc.constant("assistant"),
		content: fc.array(
			fc.oneof(
				fc.record({ type: fc.constant("text"), text: fc.string({ maxLength: 60 }) }),
				fc.record({ type: fc.constant("thinking"), thinking: fc.string({ maxLength: 40 }) }),
			),
			{ minLength: 1, maxLength: 3 },
		),
		timestamp: fc.integer({ min: 1, max: 1_000_000 }),
	}),
);
