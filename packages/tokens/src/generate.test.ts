import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { OUTPUTS, staleOutputs } from "./generate";

const ROOT = resolve(import.meta.dir, "../../..");

test("the committed outputs match the source", async () => {
	expect(await staleOutputs(ROOT)).toEqual([]);
});

test("an edited or missing output is reported as stale", async () => {
	const copy = mkdtempSync(join(tmpdir(), "tokens-"));
	try {
		const [web, native] = OUTPUTS;
		cpSync(join(ROOT, web.path), join(copy, web.path), { recursive: true });
		await Bun.write(join(copy, web.path), `${await Bun.file(join(copy, web.path)).text()} `);
		cpSync(dirname(join(ROOT, native.path)), dirname(join(copy, native.path)), { recursive: true });
		rmSync(join(copy, native.path));
		expect(await staleOutputs(copy)).toEqual([web.path, native.path]);
	} finally {
		rmSync(copy, { recursive: true, force: true });
	}
});
