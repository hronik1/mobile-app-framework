export type Outcome =
	| { kind: "pass"; passed: number; total: number; unit: string }
	| { kind: "fail"; passed: number; total: number; failures: string[] }
	| { kind: "skip"; reason: string; required: boolean }
	| { kind: "setup"; reason: string }
	| { kind: "regression"; detail: string };

export type LayerResult = { layer: string; outcome: Outcome; seconds: number };

export type ExitCode = 0 | 1 | 2 | 3;

/**
 * 2 if any layer had a setup error, otherwise 1 if any check failed or a
 * required layer was skipped (unless allowSkip), otherwise 3 on an eval
 * regression, otherwise 0. A skip is never a pass.
 */
export function exitCode(results: LayerResult[], allowSkip: boolean): ExitCode {
	const kinds = results.map((r) => r.outcome);
	if (kinds.some((o) => o.kind === "setup")) return 2;
	if (kinds.some((o) => o.kind === "fail")) return 1;
	if (!allowSkip && kinds.some((o) => o.kind === "skip" && o.required)) return 1;
	if (kinds.some((o) => o.kind === "regression")) return 3;
	return 0;
}

const NAME_WIDTH = 11;
const STATUS_WIDTH = 6;

function line(name: string, status: string, rest: string): string {
	// A multi-layer label such as "backend api" is wider than NAME_WIDTH, so keep at least one space before the status.
	const width = Math.max(NAME_WIDTH, name.length + 1);
	return `verify ${name.padEnd(width)}${status.padEnd(STATUS_WIDTH)}${rest}`;
}

export function formatResult({ layer, outcome, seconds }: LayerResult): string {
	const time = `${seconds.toFixed(1)}s`;
	switch (outcome.kind) {
		case "pass":
			return line(layer, "PASS", `${outcome.passed}/${outcome.total} ${outcome.unit}  ${time}`);
		case "fail":
			return [
				line(layer, "FAIL", `${outcome.passed}/${outcome.total}  ${time}`),
				...outcome.failures.map((f) => `  ✗ ${f}`),
			].join("\n");
		case "skip":
			return line(layer, "SKIP", outcome.reason);
		case "setup":
			return line(layer, "SETUP", `${outcome.reason}  ${time}`);
		case "regression":
			return line(layer, "REGR", `${outcome.detail}  ${time}`);
		default: {
			const _exhaustive: never = outcome;
			return _exhaustive;
		}
	}
}

export function formatSummary(
	label: string,
	results: LayerResult[],
	allowSkip: boolean,
	sha: string,
): string {
	const code = exitCode(results, allowSkip);
	const total = results.length;
	const count = (kind: Outcome["kind"]) => results.filter((r) => r.outcome.kind === kind).length;
	const requiredSkips = results.filter((r) => r.outcome.kind === "skip" && r.outcome.required).length;
	const seconds = results.reduce((sum, r) => sum + r.seconds, 0);
	const status = code === 0 ? "PASS" : code === 2 ? "SETUP" : code === 3 ? "REGR" : "FAIL";
	const parts = [
		count("setup") ? `${count("setup")} of ${total} layers had setup errors` : "",
		count("fail") ? `${count("fail")} of ${total} layers failed` : "",
		requiredSkips ? `${requiredSkips} required layers skipped${allowSkip ? " (allowed)" : ""}` : "",
		count("pass") ? `${count("pass")} of ${total} layers passed` : "",
	].filter(Boolean);
	return `---\n${line(label, status, `${parts.join(", ")}  ${seconds.toFixed(1)}s  (sha ${sha})`)}`;
}
