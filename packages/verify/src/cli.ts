import { mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadFeatures } from "./config";
import { doctor } from "./doctor";
import { SetupError } from "./errors";
import { ALL, isLayerName, type LayerName, plan } from "./layers";
import { run } from "./proc";
import { type ExitCode, exitCode, formatResult, formatSummary, type LayerResult, type Outcome } from "./result";
import { availableMemoryMb } from "./system";

const ROOT = resolve(dirname(Bun.main), "../../..");
const FLAGS = ["--real", "--visual", "--json", "--allow-skip", "--static"] as const;
type Flag = (typeof FLAGS)[number];
const USAGE = `usage: ./verify {doctor|${[...ALL, "llm-eval"].join("|")}|all}... [${FLAGS.join("] [")}] [-- <args for the layer>]`;

type Args = { targets: ("doctor" | LayerName)[]; label: string; flags: Set<Flag>; passthrough: string[] };

function isFlag(arg: string): arg is Flag {
	return FLAGS.some((flag) => flag === arg);
}

function parseArgs(argv: string[]): Args {
	const split = argv.indexOf("--");
	const own = split === -1 ? argv : argv.slice(0, split);
	const passthrough = split === -1 ? [] : argv.slice(split + 1);
	const flags = new Set<Flag>();
	const targets: Args["targets"] = [];
	const names: string[] = [];
	for (const arg of own) {
		if (isFlag(arg)) flags.add(arg);
		else if (arg === "all") targets.push(...ALL);
		else if (arg === "doctor" || isLayerName(arg)) targets.push(arg);
		else throw new SetupError(`unknown argument ${arg}\n${USAGE}`);
		if (!isFlag(arg)) names.push(arg);
	}
	if (targets.length === 0) throw new SetupError(USAGE);
	const junit = passthrough.find((arg) => /^--junit-?xml(=|$)/.test(arg));
	if (junit !== undefined) {
		throw new SetupError(`${junit}: ./verify sets the JUnit output path itself, so it cannot be passed through`);
	}
	return { targets, label: names.join(" "), flags, passthrough };
}

async function sha(): Promise<string> {
	const head = await run(["git", "rev-parse", "--short", "HEAD"], { cwd: ROOT });
	return head.code === 0 ? head.out.trim() : "unknown";
}

async function runTarget(target: Args["targets"][number], args: Args): Promise<LayerResult> {
	const started = performance.now();
	const log = `${ROOT}/verify-out/${target}.log`;
	let outcome: Outcome;
	try {
		const features = await loadFeatures(ROOT);
		if (target === "doctor") {
			outcome = await doctor(ROOT, features);
		} else {
			const decision = plan(target, features, availableMemoryMb());
			if (decision.kind === "done") {
				outcome = decision.outcome;
			} else {
				mkdirSync(dirname(log), { recursive: true });
				rmSync(log, { force: true });
				outcome = await decision.run({
					root: ROOT,
					log,
					passthrough: args.passthrough,
					features,
					real: args.flags.has("--real"),
					static: args.flags.has("--static"),
				});
			}
		}
	} catch (error) {
		if (!(error instanceof SetupError)) throw error;
		outcome = { kind: "setup", reason: error.message };
	}
	return { layer: target, outcome, seconds: (performance.now() - started) / 1000 };
}

async function main(argv: string[]): Promise<ExitCode> {
	let args: Args;
	try {
		args = parseArgs(argv);
	} catch (error) {
		if (!(error instanceof SetupError)) throw error;
		console.error(error.message);
		return 2;
	}
	const allowSkip = args.flags.has("--allow-skip");
	const head = await sha();
	const results: LayerResult[] = [];
	for (const target of args.targets) {
		const result = await runTarget(target, args);
		console.log(formatResult(result));
		results.push(result);
		if (args.flags.has("--json")) {
			await Bun.write(`${ROOT}/verify-out/${target}.json`, `${JSON.stringify({ ...result, sha: head }, null, "\t")}\n`);
		}
	}
	if (results.length > 1) console.log(formatSummary(args.label, results, allowSkip, head));
	return exitCode(results, allowSkip);
}

process.exit(await main(Bun.argv.slice(2)));
