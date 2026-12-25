import type { LayerContext } from "./layers";
import type { Outcome } from "./result";
import { playwright } from "./web-stack";

export async function web(ctx: LayerContext): Promise<Outcome> {
	const { total, passed, failures } = await playwright(ctx, "web", ["--grep-invert=@a11y", ...ctx.passthrough]);
	if (failures.length > 0) return { kind: "fail", passed, total, failures };
	return { kind: "pass", passed, total, unit: "tests" };
}
