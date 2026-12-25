import { describe, expect, test } from "bun:test";
import { contrastRatio, type Oklch, toHex } from "./color";

const REFERENCE: [Oklch, string][] = [
	[[1, 0, 0], "#ffffff"],
	[[0, 0, 0], "#000000"],
	[[0.556, 0, 0], "#737373"],
	[[0.62796, 0.25768, 29.234], "#ff0000"],
	[[0.86644, 0.29483, 142.495], "#00ff00"],
	[[0.45201, 0.31321, 264.052], "#0000ff"],
	[[0.577, 0.245, 27.325], "#e7000b"],
	[[1, 0, 0, 0.1], "#ffffff1a"],
];

describe("toHex", () => {
	test.each(REFERENCE)("converts oklch %j to %s", (color, hex) => {
		expect(toHex(color)).toBe(hex);
	});
});

describe("contrastRatio", () => {
	test("is 21 for black on white, in either order", () => {
		expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
		expect(contrastRatio("#ffffff", "#000000")).toBeCloseTo(21, 5);
	});
	test("separates the two greys on either side of 4.5", () => {
		expect(contrastRatio("#767676", "#ffffff")).toBeGreaterThan(4.5);
		expect(contrastRatio("#777777", "#ffffff")).toBeLessThan(4.5);
	});
	test("refuses a translucent color instead of ignoring its alpha", () => {
		expect(() => contrastRatio("#ffffff1a", "#000000")).toThrow("opaque");
	});
});
