import { describe, expect, test } from "bun:test";
import { SetupError } from "./errors";
import { findBreakingChanges } from "./openapi-breaking";

type Json = Record<string, unknown>;

function spec(): Json {
	return {
		openapi: "3.1.0",
		paths: {
			"/items/": {
				get: {
					parameters: [{ in: "query", name: "limit", required: false, schema: { type: "integer" } }],
					responses: {
						"200": { content: { "application/json": { schema: { $ref: "#/components/schemas/Items" } } } },
						"422": { content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
					},
				},
				post: {
					requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/ItemCreate" } } } },
					responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/Item" } } } } },
				},
			},
			"/items/{id}": {
				parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
				delete: { responses: { "204": { description: "deleted" } } },
			},
		},
		components: {
			schemas: {
				Item: {
					type: "object",
					required: ["id", "title"],
					properties: {
						id: { type: "string" },
						title: { type: "string" },
						note: { anyOf: [{ type: "string" }, { type: "null" }] },
						tags: { type: "array", items: { $ref: "#/components/schemas/Tag" } },
					},
				},
				Items: {
					type: "object",
					required: ["data"],
					properties: { data: { type: "array", items: { $ref: "#/components/schemas/Item" } } },
				},
				Tag: { type: "object", properties: { name: { type: "string" } } },
				ItemCreate: {
					type: "object",
					required: ["title"],
					properties: {
						title: { type: "string" },
						note: { anyOf: [{ type: "string" }, { type: "null" }] },
						count: { type: "integer" },
					},
				},
				Error: { type: "object", properties: { detail: { type: "string" } } },
			},
		},
	};
}

function mutate(change: (s: Json) => void): Json {
	const copy = structuredClone(spec());
	change(copy);
	return copy;
}

function paths(s: Json): Json {
	return s.paths as Json;
}

function op(s: Json, path: string, method: string): Json {
	return (paths(s)[path] as Json)[method] as Json;
}

function schema(s: Json, name: string): Json {
	return ((s.components as Json).schemas as Json)[name] as Json;
}

function props(s: Json, name: string): Json {
	return schema(s, name).properties as Json;
}

function mutualSchemas(): Json {
	return {
		A: { type: "object", properties: { b: { $ref: "#/components/schemas/B" } } },
		B: { type: "object", properties: { a: { $ref: "#/components/schemas/A" }, label: { type: "string" } } },
	};
}

function recursiveSpec(schemas?: Json): Json {
	const root = schemas === undefined ? "Node" : "A";
	return {
		openapi: "3.1.0",
		paths: {
			"/nodes/": {
				get: { responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/" + root } } } } } },
			},
		},
		components: {
			schemas: schemas ?? {
				Node: {
					type: "object",
					properties: { label: { type: "string" }, children: { type: "array", items: { $ref: "#/components/schemas/Node" } } },
				},
			},
		},
	};
}

function propsOf(s: Json, name: string): Json {
	const schemas = (s.components as Json).schemas as Json;
	return (schemas[name] as Json).properties as Json;
}

describe("findBreakingChanges", () => {
	test("an identical spec has no breaking changes", () => {
		expect(findBreakingChanges(spec(), spec())).toEqual([]);
	});

	test("the committed mobile snapshot has no breaking changes against itself", async () => {
		const snapshot = await Bun.file(`${import.meta.dir}/../../../ops/verify/contracts/mobile-1.0.0/openapi.json`).json();
		expect(findBreakingChanges(snapshot, snapshot)).toEqual([]);
	});

	test("new endpoint, new optional request field, and new response field are compatible", () => {
		const next = mutate((s) => {
			paths(s)["/tags/"] = { get: { responses: { "200": { description: "ok" } } } };
			props(s, "ItemCreate").color = { type: "string" };
			props(s, "Item").color = { type: "string" };
			(op(s, "/items/", "get").parameters as unknown[]).push({ in: "query", name: "skip", required: false });
		});
		expect(findBreakingChanges(spec(), next)).toEqual([]);
	});

	test("widening a request type and narrowing a response type are compatible", () => {
		const next = mutate((s) => {
			props(s, "ItemCreate").count = { anyOf: [{ type: "integer" }, { type: "string" }] };
			props(s, "Item").note = { type: "string" };
		});
		expect(findBreakingChanges(spec(), next)).toEqual([]);
	});

	test("removed path", () => {
		const next = mutate((s) => {
			delete paths(s)["/items/{id}"];
		});
		expect(findBreakingChanges(spec(), next)).toEqual(["/items/{id}: removed path"]);
	});

	test("removed method", () => {
		const next = mutate((s) => {
			delete (paths(s)["/items/"] as Json).post;
		});
		expect(findBreakingChanges(spec(), next)).toEqual(["POST /items/: removed method"]);
	});

	test("removed 2xx response", () => {
		const next = mutate((s) => {
			op(s, "/items/{id}", "delete").responses = { "200": { description: "ok" } };
		});
		expect(findBreakingChanges(spec(), next)).toEqual(["DELETE /items/{id}: removed 204 response"]);
	});

	test("removed non-2xx response is compatible", () => {
		const next = mutate((s) => {
			delete (op(s, "/items/", "get").responses as Json)["422"];
		});
		expect(findBreakingChanges(spec(), next)).toEqual([]);
	});

	test("new required query parameter", () => {
		const next = mutate((s) => {
			(op(s, "/items/", "get").parameters as unknown[]).push({ in: "query", name: "owner", required: true });
		});
		expect(findBreakingChanges(spec(), next)).toEqual(["GET /items/: new required query parameter 'owner'"]);
	});

	test("optional parameter became required", () => {
		const next = mutate((s) => {
			op(s, "/items/", "get").parameters = [{ in: "query", name: "limit", required: true }];
		});
		expect(findBreakingChanges(spec(), next)).toEqual(["GET /items/: now required query parameter 'limit'"]);
	});

	test("removed parameter", () => {
		const next = mutate((s) => {
			op(s, "/items/", "get").parameters = [];
		});
		expect(findBreakingChanges(spec(), next)).toEqual(["GET /items/: removed query parameter 'limit'"]);
	});

	test("removed path-level parameter", () => {
		const next = mutate((s) => {
			delete (paths(s)["/items/{id}"] as Json).parameters;
		});
		expect(findBreakingChanges(spec(), next)).toEqual(["DELETE /items/{id}: removed path parameter 'id'"]);
	});

	test("request body became required", () => {
		const old = mutate((s) => {
			(op(s, "/items/", "post").requestBody as Json).required = false;
		});
		expect(findBreakingChanges(old, spec())).toEqual(["POST /items/: request body became required"]);
	});

	test("new required request property", () => {
		const next = mutate((s) => {
			props(s, "ItemCreate").owner = { type: "string" };
			schema(s, "ItemCreate").required = ["title", "owner"];
		});
		expect(findBreakingChanges(spec(), next)).toEqual(["POST /items/ request application/json: new required request property 'owner'"]);
	});

	test("optional request property became required", () => {
		const next = mutate((s) => {
			schema(s, "ItemCreate").required = ["title", "count"];
		});
		expect(findBreakingChanges(spec(), next)).toEqual(["POST /items/ request application/json: new required request property 'count'"]);
	});

	test("request property type narrowed", () => {
		const next = mutate((s) => {
			props(s, "ItemCreate").count = { type: "string" };
		});
		expect(findBreakingChanges(spec(), next)).toEqual([
			"POST /items/ request application/json.count: request type narrowed from integer to string",
		]);
	});

	test("nullable request property became non-nullable", () => {
		const next = mutate((s) => {
			props(s, "ItemCreate").note = { type: "string" };
		});
		expect(findBreakingChanges(spec(), next)).toEqual(["POST /items/ request application/json.note: request no longer accepts null"]);
	});

	test("removed response property, through a $ref and an array", () => {
		const next = mutate((s) => {
			delete props(s, "Item").title;
		});
		expect(findBreakingChanges(spec(), next)).toEqual([
			"GET /items/ 200 response.data[]: removed response property 'title'",
			"POST /items/ 200 response: removed response property 'title'",
		]);
	});

	test("removed nested response property", () => {
		const next = mutate((s) => {
			delete props(s, "Tag").name;
		});
		expect(findBreakingChanges(spec(), next)).toEqual([
			"GET /items/ 200 response.data[].tags[]: removed response property 'name'",
			"POST /items/ 200 response.tags[]: removed response property 'name'",
		]);
	});

	test("response property became nullable", () => {
		const next = mutate((s) => {
			props(s, "Item").title = { anyOf: [{ type: "string" }, { type: "null" }] };
		});
		expect(findBreakingChanges(spec(), next)).toEqual([
			"GET /items/ 200 response.data[].title: response became nullable",
			"POST /items/ 200 response.title: response became nullable",
		]);
	});

	test("response property type changed", () => {
		const next = mutate((s) => {
			props(s, "Item").id = { type: "integer" };
		});
		expect(findBreakingChanges(spec(), next)).toEqual([
			"GET /items/ 200 response.data[].id: response type changed from string to integer",
			"POST /items/ 200 response.id: response type changed from string to integer",
		]);
	});

	test("OpenAPI 3.0 nullable and 3.1 type arrays count as nullable", () => {
		const next = mutate((s) => {
			props(s, "Item").id = { type: "string", nullable: true };
			props(s, "Item").title = { type: ["string", "null"] };
		});
		expect(findBreakingChanges(spec(), next)).toEqual([
			"GET /items/ 200 response.data[].id: response became nullable",
			"GET /items/ 200 response.data[].title: response became nullable",
			"POST /items/ 200 response.id: response became nullable",
			"POST /items/ 200 response.title: response became nullable",
		]);
	});

	test("a self-referential schema compared against itself terminates with no breaking changes", () => {
		const tree = recursiveSpec();
		expect(findBreakingChanges(tree, tree)).toEqual([]);
	});

	test("mutually recursive schemas compared against themselves terminate with no breaking changes", () => {
		const mutual = recursiveSpec(mutualSchemas());
		expect(findBreakingChanges(mutual, mutual)).toEqual([]);
	});

	test("removing a property inside a self-referential response schema is breaking", () => {
		const next = recursiveSpec();
		delete propsOf(next, "Node").label;
		expect(findBreakingChanges(recursiveSpec(), next)).toEqual(["GET /nodes/ 200 response: removed response property 'label'"]);
	});

	test("removing a property inside a mutually recursive response schema is breaking", () => {
		const next = recursiveSpec(mutualSchemas());
		delete propsOf(next, "B").label;
		expect(findBreakingChanges(recursiveSpec(mutualSchemas()), next)).toEqual([
			"GET /nodes/ 200 response.b: removed response property 'label'",
		]);
	});

	test("a spec or paths that is not an object is a setup error", () => {
		expect(() => findBreakingChanges({}, spec())).toThrow(SetupError);
		expect(() => findBreakingChanges(spec(), { openapi: "3.1.0", paths: [] })).toThrow(SetupError);
		expect(() => findBreakingChanges(null, spec())).toThrow(SetupError);
	});

	test("an unresolved $ref is a setup error", () => {
		const next = mutate((s) => {
			props(s, "Item").title = { $ref: "#/components/schemas/Missing" };
		});
		expect(() => findBreakingChanges(spec(), next)).toThrow("unresolved $ref '#/components/schemas/Missing'");
	});

	test("removed request media type", () => {
		const next = mutate((s) => {
			(op(s, "/items/", "post").requestBody as Json).content = { "application/xml": { schema: { type: "object" } } };
		});
		expect(findBreakingChanges(spec(), next)).toEqual(["POST /items/: removed request content 'application/json'"]);
	});
});
