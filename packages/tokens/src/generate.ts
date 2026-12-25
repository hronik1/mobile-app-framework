import { join, resolve } from "node:path";
import { type Oklch, toHex } from "./color";
import { colors, radius, type Scheme, spacing, typeScale } from "./tokens";

const ROOT = resolve(import.meta.dir, "../../..");

function cssColor([l, c, h, alpha]: Oklch): string {
	const opacity = alpha === undefined ? "" : ` / ${Math.round(alpha * 100)}%`;
	return `oklch(${l} ${c} ${h}${opacity})`;
}

function cssBlock(selector: string, scheme: Scheme, extra: string[]): string {
	const variables = Object.entries(colors[scheme]).map(([name, value]) => `  --${name}: ${cssColor(value)};`);
	return [`${selector} {`, ...extra, ...variables, "}", ""].join("\n");
}

export function renderCss(): string {
	return [cssBlock(":root", "light", [`  --radius: ${radius.lg / 16}rem;`]), cssBlock(".dark", "dark", [])].join("\n");
}

function key(name: string): string {
	return /^[a-z][a-zA-Z0-9]*$/.test(name) ? name : JSON.stringify(name);
}

function literal(value: unknown, depth: number): string {
	if (typeof value !== "object" || value === null) return JSON.stringify(value);
	const indent = "  ".repeat(depth + 1);
	const entries = Object.entries(value).map(([name, child]) => `${indent}${key(name)}: ${literal(child, depth + 1)},`);
	return `{\n${entries.join("\n")}\n${"  ".repeat(depth)}}`;
}

function hexPalette(scheme: Scheme): Record<string, string> {
	return Object.fromEntries(Object.entries(colors[scheme]).map(([name, value]) => [name, toHex(value)]));
}

export function renderNative(): string {
	const tables = { colors: { light: hexPalette("light"), dark: hexPalette("dark") }, spacing, radius, typeScale };
	const exports = Object.entries(tables).map(([name, value]) => `export const ${name} = ${literal(value, 0)} as const\n`);
	return [...exports, "export type ColorScheme = keyof typeof colors\nexport type ColorName = keyof typeof colors.light\n"].join("\n");
}

export const OUTPUTS = [
	{ path: "frontend/src/tokens.css", render: renderCss },
	{ path: "mobile/src/ui/tokens.native.ts", render: renderNative },
] as const;

export async function staleOutputs(root: string): Promise<string[]> {
	const stale: string[] = [];
	for (const { path, render } of OUTPUTS) {
		const file = Bun.file(join(root, path));
		if (!(await file.exists()) || (await file.text()) !== render()) stale.push(path);
	}
	return stale;
}

if (import.meta.main) {
	if (Bun.argv.includes("--check")) {
		const stale = await staleOutputs(ROOT);
		for (const path of stale) console.error(`${path} is stale. Run bun run tokens:generate and commit the result.`);
		process.exit(stale.length > 0 ? 1 : 0);
	}
	for (const { path, render } of OUTPUTS) await Bun.write(join(ROOT, path), render());
}
