import { api } from "./api";
import { asyncLayer } from "./async";
import { backend } from "./backend";
import { cloud } from "./cloud";
import type { Features } from "./config";
import { deploy } from "./deploy";
import { design } from "./design";
import { e2e } from "./e2e";
import { llm } from "./llm";
import { llmEval } from "./llm-eval";
import { migrations } from "./migrations";
import { mobile } from "./mobile";
import type { Outcome } from "./result";
import { scaffold } from "./scaffold";
import { web } from "./web";

export type LayerContext = { root: string; log: string; passthrough: string[]; features: Features; real: boolean; static: boolean };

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

const BACKEND_MEMORY_MB = 2048;
const API_MEMORY_MB = 1024;
const MIGRATIONS_MEMORY_MB = 1024;
const BROWSER_MEMORY_MB = 2048;
const DEPLOY_MEMORY_MB = 6144;

export const LAYERS = {
	backend: { status: "built", minMemoryMb: BACKEND_MEMORY_MB, run: backend },
	migrations: { status: "built", minMemoryMb: MIGRATIONS_MEMORY_MB, run: migrations },
	api: { status: "built", minMemoryMb: API_MEMORY_MB, run: api },
	async: { status: "built", gate: asyncOn, minMemoryMb: BACKEND_MEMORY_MB, run: asyncLayer },
	push: { status: "planned", pr: 25, gate: pushOn },
	realtime: { status: "planned", pr: 26, gate: realtimeOn },
	search: { status: "planned", pr: 33, gate: searchOn },
	llm: { status: "built", gate: llmOn, minMemoryMb: API_MEMORY_MB, run: llm },
	"llm-eval": { status: "built", gate: llmOn, minMemoryMb: 4096, run: llmEval },
	web: { status: "built", gate: webOn, minMemoryMb: BROWSER_MEMORY_MB, run: web },
	design: { status: "built", minMemoryMb: BROWSER_MEMORY_MB, run: design },
	mobile: { status: "built", minMemoryMb: 4096, run: mobile },
	e2e: { status: "built", minMemoryMb: 4096, run: e2e },
	scaffold: { status: "built", minMemoryMb: BACKEND_MEMORY_MB, run: scaffold },
	deploy: { status: "built", minMemoryMb: DEPLOY_MEMORY_MB, run: deploy },
	cloud: { status: "built", minMemoryMb: API_MEMORY_MB, run: cloud },
} satisfies Record<string, Layer>;

export type LayerName = keyof typeof LAYERS;

export function isLayerName(name: string): name is LayerName {
	return Object.hasOwn(LAYERS, name);
}

export const ALL: LayerName[] = Object.keys(LAYERS).filter((name): name is LayerName => isLayerName(name) && name !== "llm-eval");

export type Plan = { kind: "run"; run: (ctx: LayerContext) => Promise<Outcome> } | { kind: "done"; outcome: Outcome };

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
