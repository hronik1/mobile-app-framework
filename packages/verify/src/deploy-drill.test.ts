import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { certificateMismatch, chartVersion, issuedCertBase64 } from "./deploy-drill";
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

describe("issuedCertBase64", () => {
	test("returns the base64 tls.crt of the api-tls secret", () => {
		const cert = btoa("-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
		expect(issuedCertBase64({ data: { "tls.crt": cert, "tls.key": "a2V5" } })).toBe(cert);
	});

	test("rejects a missing data, missing tls.crt, empty, or whitespace-only tls.crt and names both", () => {
		for (const secret of [
			{},
			{ data: {} },
			{ data: { "tls.crt": "" } },
			{ data: { "tls.crt": "  \n" } },
			{ data: { "tls.crt": 1 } },
			null,
		]) {
			expect(() => issuedCertBase64(secret)).toThrow(SetupError);
			expect(() => issuedCertBase64(secret)).toThrow("secret api-tls has no tls.crt");
		}
	});
});

describe("certificateMismatch", () => {
	const issued = "AA:BB:CC";

	test("passes when the served certificate is the issued one", () => {
		expect(certificateMismatch(issued, issued)).toBeUndefined();
	});

	test("reports no certificate served when none is served", () => {
		expect(certificateMismatch(issued, undefined)).toBe("no certificate served");
		expect(certificateMismatch(issued, "")).toBe("no certificate served");
	});

	test("reports another certificate served when the fingerprints differ", () => {
		expect(certificateMismatch(issued, "DD:EE:FF")).toBe("another certificate is served");
	});
});
