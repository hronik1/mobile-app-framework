import { api } from "./api";
import { asyncLayer } from "./async";
import { backend } from "./backend";
import type { Features } from "./config";
import { migrations } from "./migrations";
import type { Outcome } from "./result";

export type LayerContext = { root: string; log: string; passthrough: string[]; features: Features };

type Gate = { feature: string; enabled: (features: Features) => boolean };

type Layer =
	| { status: "built"; gate?: Gate; minMemoryMb: number; run: (ctx: LayerContext) => Promise<Outcome> }
	| { status: "planned"; gate?: Gate; pr: number };

const asyncOn: Gate = { feature: "async", enabled: (f) => f.async !== "none" };
const pushOn: Gate = { feature: "push", enabled: (f) => f.push !== "none" };
const realtimeOn: Gate = { feature: "realtime", enabled: (f) => f.realtime !== "none" };
const searchOn: Gate = { feature: "search", enabled: (f) => f.search !== "none" };
const llmOn: Gate = { feature: "llm", enabled: (f) => f.llm !== "none" };
const webOn: Gate = { feature: "web", enabled: (f) => f.web };

// Measured peaks on an 8-core x86_64 box, rounded up. backend: 1.7 GB, mostly
// 8 xdist workers, so it grows with cores. api: 0.6 GB. See ops/verify/README.md.
const BACKEND_MEMORY_MB = 2048;
const API_MEMORY_MB = 1024;
const MIGRATIONS_MEMORY_MB = 1024;

/** Every layer in the order `./verify all` runs them. PR numbers are rows of the RFC 0001 PR stack. */
export const LAYERS = {
	backend: { status: "built", minMemoryMb: BACKEND_MEMORY_MB, run: backend },
	migrations: { status: "built", minMemoryMb: MIGRATIONS_MEMORY_MB, run: migrations },
	api: { status: "built", minMemoryMb: API_MEMORY_MB, run: api },
	async: { status: "built", gate: asyncOn, minMemoryMb: BACKEND_MEMORY_MB, run: asyncLayer },
	push: { status: "planned", pr: 25, gate: pushOn },
	realtime: { status: "planned", pr: 26, gate: realtimeOn },
	search: { status: "planned", pr: 33, gate: searchOn },
	llm: { status: "planned", pr: 13, gate: llmOn },
	"llm-eval": { status: "planned", pr: 14, gate: llmOn },
	web: { status: "planned", pr: 12, gate: webOn },
	design: { status: "planned", pr: 12 },
	mobile: { status: "planned", pr: 15 },
	e2e: { status: "planned", pr: 15 },
	scaffold: { status: "planned", pr: 16 },
	deploy: { status: "planned", pr: 19 },
	cloud: { status: "planned", pr: 20 },
} satisfies Record<string, Layer>;

export type LayerName = keyof typeof LAYERS;

export function isLayerName(name: string): name is LayerName {
	return Object.hasOwn(LAYERS, name);
}

/** Layers that `./verify all` runs: every layer except the eval suite. */
export const ALL: LayerName[] = Object.keys(LAYERS).filter((name): name is LayerName => isLayerName(name) && name !== "llm-eval");

export type Plan = { kind: "run"; run: (ctx: LayerContext) => Promise<Outcome> } | { kind: "done"; outcome: Outcome };

/** Decide what a layer does on this box before anything runs. */
export function plan(name: LayerName, features: Features, availableMb: number): Plan {
	const layer: Layer = LAYERS[name];
	if (layer.gate && !layer.gate.enabled(features)) {
		return { kind: "done", outcome: { kind: "skip", reason: `feature ${layer.gate.feature} off`, required: false } };
	}
	if (layer.status === "planned") {
		return { kind: "done", outcome: { kind: "setup", reason: `not built yet (PR ${layer.pr})` } };
	}
	if (availableMb < layer.minMemoryMb) {
		const reason = `needs ${(layer.minMemoryMb / 1024).toFixed(1)} GB RAM, box has ${(availableMb / 1024).toFixed(1)} GB`;
		return { kind: "done", outcome: { kind: "skip", reason, required: true } };
	}
	return { kind: "run", run: layer.run };
}
