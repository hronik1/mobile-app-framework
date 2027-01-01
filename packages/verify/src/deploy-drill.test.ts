import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { awaitSync, certificateMismatch, chartVersion, issuedCertBase64, type SyncOperation } from "./deploy-drill";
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

const DIGEST = "sha256:aaaa";
const DEADLINE =
	"ComparisonError: Failed to load target state: failed to generate manifest for source 1 of 1: rpc error: code = DeadlineExceeded desc = context deadline exceeded";
const RESET =
	"ComparisonError: Failed to load target state: failed to generate manifest for source 1 of 1: rpc error: code = DeadlineExceeded desc = stream terminated by RST_STREAM with error code: CANCEL";
const BAD_TEMPLATE =
	"ComparisonError: Failed to load target state: failed to generate manifest for source 1 of 1: rpc error: code = Unknown desc = failed to execute helm template: exit status 1";

function failed(message: string, finishedAt: string): SyncOperation {
	return { phase: "Error", message, startedAt: "t0", finishedAt, digest: DIGEST };
}

function scriptedClock() {
	let now = 0;
	return {
		now: () => now,
		sleep: async (ms: number) => {
			now += ms;
		},
	};
}

async function runSync(polls: (SyncOperation | undefined)[]) {
	let refreshes = 0;
	let index = 0;
	const poll = async () => polls[Math.min(index++, polls.length - 1)];
	const refresh = async () => {
		refreshes++;
	};
	const outcome = await awaitSync(DIGEST, poll, refresh, scriptedClock()).then(
		() => "synced",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	return { outcome, refreshes, polls: index };
}

describe("awaitSync", () => {
	test("refreshes a transient DeadlineExceeded ComparisonError and succeeds once a later sync succeeds", async () => {
		const result = await runSync([
			failed(DEADLINE, "t1"),
			failed(DEADLINE, "t1"),
			{ phase: "Running", digest: DIGEST },
			{ phase: "Succeeded", digest: DIGEST },
		]);
		expect(result).toEqual({ outcome: "synced", refreshes: 1, polls: 4 });
	});

	test("refreshes again when a retried sync fails with a new transient RST_STREAM ComparisonError", async () => {
		const result = await runSync([
			failed(DEADLINE, "t1"),
			{ phase: "Running", digest: DIGEST },
			failed(RESET, "t2"),
			{ phase: "Succeeded", digest: DIGEST },
		]);
		expect(result).toEqual({ outcome: "synced", refreshes: 2, polls: 4 });
	});

	test("fails at the sync deadline with the persistent transient ComparisonError", async () => {
		const result = await runSync([failed(RESET, "t1")]);
		expect(result.outcome).toBe(`timed out after 420s waiting for Argo CD sync of ${DIGEST}: ${RESET}`);
		expect(result.refreshes).toBe(1);
	});

	test("fails fast on a non-transient ComparisonError with its diagnostic", async () => {
		const result = await runSync([failed(BAD_TEMPLATE, "t1"), { phase: "Succeeded", digest: DIGEST }]);
		expect(result).toEqual({ outcome: BAD_TEMPLATE, refreshes: 0, polls: 1 });
	});

	test("retries the refresh on the next poll when the first refresh rejects", async () => {
		let polls = 0;
		let refreshes = 0;
		let synced = false;
		await awaitSync(
			DIGEST,
			async () => {
				polls++;
				return synced ? { phase: "Succeeded", digest: DIGEST } : failed(DEADLINE, "t1");
			},
			async () => {
				refreshes++;
				if (refreshes === 1) throw new Error("kubectl annotate application maf failed: connection reset");
				synced = true;
			},
			scriptedClock(),
		);
		expect({ polls, refreshes }).toEqual({ polls: 3, refreshes: 2 });
	});

	test("fails fast on a Helm template parse error containing unexpected EOF", async () => {
		const parseError =
			"ComparisonError: Failed to load target state: failed to generate manifest for source 1 of 1: rpc error: code = Unknown desc = failed to execute helm template: parse error at maf/templates/api.yaml:12: unclosed action: unexpected EOF";
		const result = await runSync([failed(parseError, "t1"), { phase: "Succeeded", digest: DIGEST }]);
		expect(result).toEqual({ outcome: parseError, refreshes: 0, polls: 1 });
	});

	test("ignores an operation for another digest", async () => {
		const result = await runSync([
			{ ...failed(BAD_TEMPLATE, "t1"), digest: "sha256:bbbb" },
			{ phase: "Succeeded", digest: DIGEST },
		]);
		expect(result).toEqual({ outcome: "synced", refreshes: 0, polls: 2 });
	});
});
