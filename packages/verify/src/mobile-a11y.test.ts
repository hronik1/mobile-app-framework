import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { checkMobile, findViolations } from "./mobile-a11y";

const check = (jsx: string) => findViolations("x.tsx", `export const x = () => ${jsx}`);
const labelled = 'accessibilityRole="button" accessibilityLabel={label}';

describe("findViolations", () => {
	test("accepts a labelled pressable", () => {
		expect(check(`<Pressable ${labelled} />`)).toEqual([]);
	});

	test.each([
		['<Pressable accessibilityRole="button" />', "accessibilityLabel"],
		["<Pressable accessibilityLabel={label}><Text /></Pressable>", "accessibilityRole"],
		['<Pressable accessibilityRole="button" accessibilityLabel="" />', "accessibilityLabel"],
		['<Pressable accessibilityRole="button" accessibilityLabel={undefined} />', "accessibilityLabel"],
		['<Pressable {...props} accessibilityRole="button" />', "accessibilityLabel"],
		['<RN.Pressable accessibilityRole="button" />', "accessibilityLabel"],
		['<TouchableOpacity accessibilityRole="button" />', "accessibilityLabel"],
	])("rejects %s", (jsx, attribute) => {
		expect(check(jsx)).toEqual([expect.stringContaining(`needs ${attribute}`)]);
	});

	test("follows a renamed import", () => {
		const source = 'import { Pressable as Tap } from "react-native"\nexport const x = () => <Tap />';
		expect(findViolations("x.tsx", source)).toEqual(["x.tsx:2 <Tap> needs accessibilityRole", "x.tsx:2 <Tap> needs accessibilityLabel"]);
	});

	test.each([
		"<Text allowFontScaling={false} />",
		"<Text {...{ allowFontScaling: false }} />",
		"{ Text.defaultProps.allowFontScaling = false }",
	])("rejects disabled font scaling in %s", (jsx) => {
		expect(check(jsx)).toEqual([expect.stringContaining("allowFontScaling")]);
	});

	test("accepts font scaling left on", () => {
		expect(check("<Text allowFontScaling />")).toEqual([]);
	});
});

test("the mobile app has no violations", async () => {
	const { files, violations } = await checkMobile(resolve(import.meta.dir, "../../.."));
	expect(violations).toEqual([]);
	expect(files).toBeGreaterThan(0);
});
