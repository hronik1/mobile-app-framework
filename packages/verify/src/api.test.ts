import { describe, expect, test } from "bun:test";
import { parseVersion, selectSnapshots } from "./api";

describe("selectSnapshots", () => {
	const dirs = ["mobile-1.0.0", "mobile-1.2.0", "mobile-0.9.0", "mobile-2.0.1"];

	test("includes snapshots at or above the minimum and skips older ones", () => {
		expect(selectSnapshots(dirs, "1.0.0")).toEqual({
			supported: ["mobile-1.0.0", "mobile-1.2.0", "mobile-2.0.1"],
			skipped: ["mobile-0.9.0"],
			invalid: [],
		});
		expect(selectSnapshots(dirs, "1.1.0").supported).toEqual(["mobile-1.2.0", "mobile-2.0.1"]);
	});

	test("compares versions numerically, not as strings", () => {
		expect(selectSnapshots(["mobile-1.10.0", "mobile-1.9.0"], "1.10.0")).toEqual({
			supported: ["mobile-1.10.0"],
			skipped: ["mobile-1.9.0"],
			invalid: [],
		});
	});

	test("ignores entries that are not mobile snapshots", () => {
		expect(selectSnapshots(["openapi.json", "README.md", "workflow-histories"], "1.0.0").supported).toEqual([]);
	});

	test("reports malformed mobile snapshot names", () => {
		expect(selectSnapshots(["mobile-1.0", "mobile-v1.0.0", "mobile-01.0.0", "mobile-1.0.0"], "1.0.0")).toEqual({
			supported: ["mobile-1.0.0"],
			skipped: [],
			invalid: ["mobile-1.0", "mobile-v1.0.0", "mobile-01.0.0"],
		});
	});

	test("rejects a malformed minimum version", () => {
		expect(() => selectSnapshots(dirs, "latest")).toThrow("not MAJOR.MINOR.PATCH");
	});

	test("parseVersion accepts only MAJOR.MINOR.PATCH", () => {
		expect(parseVersion("1.2.3")).toEqual([1, 2, 3]);
		expect(parseVersion("1.2")).toBeUndefined();
		expect(parseVersion("1.2.3-beta")).toBeUndefined();
	});
});
