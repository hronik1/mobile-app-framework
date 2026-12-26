import { SetupError } from "./errors";

type Json = Record<string, unknown>;

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown): Json {
	return isObject(value) ? value : {};
}

function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function resolve(spec: Json, value: unknown, seen: Set<string> = new Set()): Json {
	let node = object(value);
	while (typeof node.$ref === "string" && !seen.has(node.$ref)) {
		const ref = node.$ref;
		seen.add(ref);
		let target: unknown = spec;
		for (const part of ref.replace(/^#\//, "").split("/")) {
			const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
			if (!isObject(target) || !(key in target)) throw new SetupError(`unresolved $ref '${ref}'`);
			target = target[key];
		}
		if (!isObject(target)) throw new SetupError(`unresolved $ref '${ref}'`);
		node = target;
	}
	return node;
}

type Shape = { types: Set<string>; nullable: boolean; variants: Json[] };

function shape(spec: Json, schema: unknown): Shape {
	const node = resolve(spec, schema);
	const union = [...list(node.anyOf), ...list(node.oneOf)];
	const variants = union.length > 0 ? union.map((member) => resolve(spec, member)) : [node];
	const types = new Set<string>();
	let nullable = node.nullable === true;
	for (const variant of variants) {
		if (variant.nullable === true) nullable = true;
		const declared = Array.isArray(variant.type) ? variant.type : [variant.type];
		for (const type of declared) {
			if (type === "null") nullable = true;
			else if (typeof type === "string") types.add(type);
		}
		if (variant.type === undefined && isObject(variant.properties)) types.add("object");
		if (variant.type === undefined && variant.items !== undefined) types.add("array");
	}
	return { types, nullable, variants };
}

function names(types: Set<string>): string {
	return [...types].sort().join("|") || "any";
}

function variantOf(s: Shape, type: string): Json {
	return s.variants.find((variant) => variant.type === type || (type === "object" && isObject(variant.properties))) ?? {};
}

type Seen = WeakMap<Json, Map<Json, Set<Direction>>>;

function resolvedVariant(s: Shape): Json {
	return s.variants.find((variant) => variant.type !== "null") ?? s.variants[0] ?? {};
}

type Direction = "request" | "response";

function compareSchema(
	oldSpec: Json,
	newSpec: Json,
	oldSchema: unknown,
	newSchema: unknown,
	where: string,
	direction: Direction,
	out: string[],
	seen: Seen,
): void {
	const before = shape(oldSpec, oldSchema);
	const after = shape(newSpec, newSchema);
	const oldNode = resolvedVariant(before);
	const newNode = resolvedVariant(after);
	let partners = seen.get(oldNode);
	if (partners === undefined) {
		partners = new Map();
		seen.set(oldNode, partners);
	}
	const directions = partners.get(newNode) ?? new Set<Direction>();
	if (directions.has(direction)) return;
	directions.add(direction);
	partners.set(newNode, directions);
	try {
		compareResolved(oldSpec, newSpec, before, after, where, direction, out, seen);
	} finally {
		directions.delete(direction);
	}
}

function compareResolved(
	oldSpec: Json,
	newSpec: Json,
	before: Shape,
	after: Shape,
	where: string,
	direction: Direction,
	out: string[],
	seen: Seen,
): void {
	if (direction === "request") {
		const rejected = [...before.types].filter((type) => after.types.size > 0 && !after.types.has(type));
		if (rejected.length > 0) out.push(`${where}: request type narrowed from ${names(before.types)} to ${names(after.types)}`);
		if (before.nullable && !after.nullable) out.push(`${where}: request no longer accepts null`);
	} else {
		const added = [...after.types].filter((type) => before.types.size > 0 && !before.types.has(type));
		if (added.length > 0) out.push(`${where}: response type changed from ${names(before.types)} to ${names(after.types)}`);
		if (!before.nullable && after.nullable) out.push(`${where}: response became nullable`);
	}

	if (before.types.has("object") && after.types.has("object")) {
		const oldObject = variantOf(before, "object");
		const newObject = variantOf(after, "object");
		const oldProps = object(oldObject.properties);
		const newProps = object(newObject.properties);
		const oldRequired = new Set(list(oldObject.required));
		const newRequired = new Set(list(newObject.required));
		if (direction === "request") {
			for (const name of newRequired) {
				if (typeof name === "string" && !oldRequired.has(name)) out.push(`${where}: new required request property '${name}'`);
			}
		} else {
			for (const name of Object.keys(oldProps)) {
				if (!(name in newProps)) out.push(`${where}: removed response property '${name}'`);
			}
		}
		for (const [name, oldProp] of Object.entries(oldProps)) {
			if (name in newProps) compareSchema(oldSpec, newSpec, oldProp, newProps[name], `${where}.${name}`, direction, out, seen);
		}
	}

	if (before.types.has("array") && after.types.has("array")) {
		const oldItems = variantOf(before, "array").items;
		const newItems = variantOf(after, "array").items;
		if (oldItems !== undefined && newItems !== undefined)
			compareSchema(oldSpec, newSpec, oldItems, newItems, `${where}[]`, direction, out, seen);
	}
}

type Parameter = { location: string; name: string; required: boolean };

function parameters(spec: Json, pathItem: Json, operation: Json): Map<string, Parameter> {
	const found = new Map<string, Parameter>();
	for (const raw of [...list(pathItem.parameters), ...list(operation.parameters)]) {
		const param = resolve(spec, raw);
		if (typeof param.name !== "string" || typeof param.in !== "string") continue;
		found.set(`${param.in} ${param.name}`, {
			location: param.in,
			name: param.name,
			required: param.required === true || param.in === "path",
		});
	}
	return found;
}

function content(spec: Json, holder: unknown): Map<string, unknown> {
	const media = object(resolve(spec, holder).content);
	return new Map(Object.entries(media).map(([type, value]) => [type, object(value).schema]));
}

function specObject(value: unknown, name: string): Json {
	if (!isObject(value)) throw new SetupError(`the ${name} OpenAPI spec is not an object`);
	return value;
}

export function findBreakingChanges(oldSpec: unknown, newSpec: unknown): string[] {
	const before = specObject(oldSpec, "old");
	const after = specObject(newSpec, "new");
	const out: string[] = [];
	const seen: Seen = new WeakMap();
	const newPaths = specObject(after.paths, "new paths");
	for (const [path, oldItemRaw] of Object.entries(specObject(before.paths, "old paths"))) {
		const oldItem = resolve(before, oldItemRaw);
		if (!(path in newPaths)) {
			out.push(`${path}: removed path`);
			continue;
		}
		const newItem = resolve(after, newPaths[path]);
		for (const method of METHODS) {
			if (!(method in oldItem)) continue;
			const label = `${method.toUpperCase()} ${path}`;
			if (!(method in newItem)) {
				out.push(`${label}: removed method`);
				continue;
			}
			const oldOp = object(oldItem[method]);
			const newOp = object(newItem[method]);

			const oldParams = parameters(before, oldItem, oldOp);
			const newParams = parameters(after, newItem, newOp);
			for (const [id, param] of oldParams) {
				if (!newParams.has(id)) out.push(`${label}: removed ${param.location} parameter '${param.name}'`);
			}
			for (const [id, param] of newParams) {
				const old = oldParams.get(id);
				if (param.required && (old === undefined || !old.required)) {
					out.push(`${label}: ${old === undefined ? "new" : "now"} required ${param.location} parameter '${param.name}'`);
				}
			}

			if (newOp.requestBody !== undefined) {
				const newBody = resolve(after, newOp.requestBody);
				const oldBody = oldOp.requestBody === undefined ? undefined : resolve(before, oldOp.requestBody);
				if (newBody.required === true && (oldBody === undefined || oldBody.required !== true)) {
					out.push(`${label}: request body became required`);
				}
				if (oldBody !== undefined) {
					const newContent = content(after, newBody);
					for (const [type, oldSchema] of content(before, oldBody)) {
						if (!newContent.has(type)) {
							out.push(`${label}: removed request content '${type}'`);
							continue;
						}
						compareSchema(before, after, oldSchema, newContent.get(type), `${label} request ${type}`, "request", out, seen);
					}
				}
			}

			const newResponses = object(newOp.responses);
			for (const [status, oldResponse] of Object.entries(object(oldOp.responses))) {
				if (!/^2\d\d$/.test(status)) continue;
				if (!(status in newResponses)) {
					out.push(`${label}: removed ${status} response`);
					continue;
				}
				const newContent = content(after, newResponses[status]);
				for (const [type, oldSchema] of content(before, oldResponse)) {
					if (!newContent.has(type)) {
						out.push(`${label}: removed ${status} response content '${type}'`);
						continue;
					}
					compareSchema(before, after, oldSchema, newContent.get(type), `${label} ${status} response`, "response", out, seen);
				}
			}
		}
	}
	return out;
}
