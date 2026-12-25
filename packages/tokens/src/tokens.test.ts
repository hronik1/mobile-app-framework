import { describe, expect, test } from "bun:test";
import { contrastRatio, toHex, toLinearSrgb } from "./color";
import { colors, type Scheme, textPairs } from "./tokens";

const AA_TEXT = 4.5;
const GAMUT_SLACK = 0.001;
const SCHEMES: Scheme[] = ["light", "dark"];

describe.each(SCHEMES)("%s theme", (scheme) => {
	test.each([...textPairs])("%s on %s meets WCAG AA", (text, surface) => {
		expect(contrastRatio(toHex(colors[scheme][text]), toHex(colors[scheme][surface]))).toBeGreaterThanOrEqual(AA_TEXT);
	});

	test.each([...new Set(textPairs.flat())])("%s is inside sRGB, so the checked contrast is what renders", (name) => {
		for (const channel of toLinearSrgb(colors[scheme][name])) {
			expect(channel).toBeGreaterThanOrEqual(-GAMUT_SLACK);
			expect(channel).toBeLessThanOrEqual(1 + GAMUT_SLACK);
		}
	});
});

test("every foreground color is checked against its surface", () => {
	const checked = new Set(textPairs.map(([text]) => text));
	const foregrounds = Object.keys(colors.light).filter((name) => name.endsWith("foreground"));
	expect(foregrounds.filter((name) => !checked.has(name as never))).toEqual([]);
});
