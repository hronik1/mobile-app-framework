import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chartVersion } from "./deploy-drill";
import { SetupError } from "./errors";

describe("chartVersion", () => {
	test("reads the version from the chart's Chart.yaml", () => {
		const chart = readFileSync(join(import.meta.dir, "../../../ops/deploy/chart/Chart.yaml"), "utf8");
		const declared = chart.split("\n").find((line) => line.startsWith("version: "));
		expect(declared).toBeDefined();
		expect(`version: ${chartVersion(chart)}`).toBe(declared ?? "");
		expect(chartVersion('name: maf\nversion: "0.2.0"\n')).toBe("0.2.0");
	});

	test("rejects a missing, empty, or non-string version and names the field", () => {
		for (const chart of ["name: maf\n", "name: maf\nversion:\n", 'name: maf\nversion: "  "\n', "name: maf\nversion: 1\n", ""]) {
			expect(() => chartVersion(chart)).toThrow(SetupError);
			expect(() => chartVersion(chart)).toThrow("Chart.yaml has no version field");
		}
	});
});
