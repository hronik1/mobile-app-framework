import { describe, expect, test } from "bun:test";
import { ItemsService } from "../../../frontend/src/client/sdk.gen";
import { auth, signUp } from "./client";

describe("items", () => {
	test("create, read, update, list, and delete an item", async () => {
		const { token } = await signUp();
		const { data: created } = await ItemsService.createItem({ ...auth(token), body: { title: "first" } });
		expect(created.title).toBe("first");

		const { data: read } = await ItemsService.readItem({ ...auth(token), path: { id: created.id } });
		expect(read.id).toBe(created.id);

		const { data: updated } = await ItemsService.updateItem({
			...auth(token),
			path: { id: created.id },
			body: { title: "renamed" },
		});
		expect(updated.title).toBe("renamed");

		const { data: list } = await ItemsService.readItems(auth(token));
		expect(list.data.map((item) => item.id)).toEqual([created.id]);

		await ItemsService.deleteItem({ ...auth(token), path: { id: created.id } });
		const gone = await ItemsService.readItem({ ...auth(token), path: { id: created.id }, throwOnError: false });
		expect(gone.status).toBe(404);
	});

	test("another user cannot read the item", async () => {
		const owner = await signUp();
		const other = await signUp();
		const { data: item } = await ItemsService.createItem({ ...auth(owner.token), body: { title: "private" } });
		const result = await ItemsService.readItem({ ...auth(other.token), path: { id: item.id }, throwOnError: false });
		expect(result.status).toBe(403);
	});

	test("a missing title returns 422 with field-level errors", async () => {
		const { token } = await signUp();
		const result = await ItemsService.createItem({
			...auth(token),
			// The generated type requires a title. Send an invalid body on purpose.
			body: JSON.parse("{}"),
			throwOnError: false,
		});
		expect(result.status).toBe(422);
		expect(result.error).toMatchObject({ detail: [{ loc: ["body", "title"], type: "missing" }] });
	});
});
