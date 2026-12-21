import { SetupError } from "./errors";

const CHOICES = {
	async: ["none", "outbox", "outbox+workflows"],
	search: ["none", "postgres", "opensearch"],
	cache: ["none", "in-process", "valkey"],
	flags: ["none", "flagd"],
	observability: ["none", "otlp", "lgtm"],
	llm: ["none", "llama.rn"],
	push: ["none", "expo", "direct"],
	realtime: ["none", "postgres", "valkey"],
	deploy_driver: ["actions-argo", "octopus"],
} as const;

type Choices = typeof CHOICES;
export type Features = { [K in keyof Choices]: Choices[K][number] } & {
	web: boolean;
};

const KEYS = [...Object.keys(CHOICES), "web"];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pick<const C extends readonly string[]>(
	features: Record<string, unknown>,
	key: string,
	choices: C,
): C[number] {
	const value = features[key];
	const hit = choices.find((choice) => choice === value);
	if (hit === undefined) {
		throw new SetupError(
			`framework.yml: features.${key} must be one of ${choices.join(", ")}, got ${JSON.stringify(value)}`,
		);
	}
	return hit;
}

/** Parse the parsed YAML of framework.yml. Throws SetupError on any unknown or missing key. */
export function parseFeatures(raw: unknown): Features {
	if (!isRecord(raw) || !isRecord(raw.features)) {
		throw new SetupError("framework.yml: expected a top-level `features` map");
	}
	const features = raw.features;
	const unknown = Object.keys(features).filter((key) => !KEYS.includes(key));
	if (unknown.length > 0) {
		throw new SetupError(`framework.yml: unknown features ${unknown.join(", ")}`);
	}
	if (typeof features.web !== "boolean") {
		throw new SetupError("framework.yml: features.web must be true or false");
	}
	return {
		async: pick(features, "async", CHOICES.async),
		search: pick(features, "search", CHOICES.search),
		cache: pick(features, "cache", CHOICES.cache),
		flags: pick(features, "flags", CHOICES.flags),
		observability: pick(features, "observability", CHOICES.observability),
		llm: pick(features, "llm", CHOICES.llm),
		push: pick(features, "push", CHOICES.push),
		realtime: pick(features, "realtime", CHOICES.realtime),
		deploy_driver: pick(features, "deploy_driver", CHOICES.deploy_driver),
		web: features.web,
	};
}

export async function loadFeatures(root: string): Promise<Features> {
	const file = Bun.file(`${root}/framework.yml`);
	if (!(await file.exists())) {
		throw new SetupError("framework.yml not found at the repo root");
	}
	let raw: unknown;
	try {
		raw = Bun.YAML.parse(await file.text());
	} catch (error) {
		throw new SetupError(`framework.yml: ${error instanceof Error ? error.message : String(error)}`);
	}
	return parseFeatures(raw);
}
