import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ENVS_DIR = "infra/terraform/envs";

export class HclParseError extends Error {}

type Token = {
	kind: "word" | "string" | "punct" | "newline";
	text: string;
	line: number;
};

const PUNCT = new Set(["{", "}", "[", "]", "(", ")", "=", ",", ".", ":", "?", "+", "-", "*", "/", "%", "!", "<", ">", "&", "|"]);
const WORD = /[A-Za-z0-9_-]/;
const TWO_CHAR = ["==", "!=", "<=", ">=", "&&", "||", "=>", "::"];

function readQuoted(source: string, start: number, line: number): { text: string; end: number } {
	let i = start + 1;
	let depth = 0;
	while (i < source.length) {
		const c = source[i];
		if (c === "\\") {
			i += 2;
			continue;
		}
		if (depth === 0 && c === '"') return { text: source.slice(start, i + 1), end: i + 1 };
		if ((c === "$" || c === "%") && source[i + 1] === "{") {
			depth++;
			i += 2;
			continue;
		}
		if (depth > 0 && c === "}") depth--;
		if (depth > 0 && c === '"') {
			i = readQuoted(source, i, line).end;
			continue;
		}
		if (depth === 0 && c === "\n") throw new HclParseError(`line ${line}: unterminated string`);
		i++;
	}
	throw new HclParseError(`line ${line}: unterminated string`);
}

function readHeredoc(source: string, start: number, line: number): { text: string; end: number; lines: number } {
	const header = /^<<-?([A-Za-z_][A-Za-z0-9_]*)[^\S\n]*\r?\n/.exec(source.slice(start));
	const marker = header?.[1];
	if (header === null || marker === undefined) throw new HclParseError(`line ${line}: malformed heredoc`);
	let i = start + header[0].length;
	let lines = 1;
	while (i <= source.length) {
		const nl = source.indexOf("\n", i);
		const end = nl === -1 ? source.length : nl;
		if (source.slice(i, end).trim() === marker) {
			return {
				text: source.slice(start, end).replace(/\s+/g, " "),
				end: nl === -1 ? end : end + 1,
				lines: lines + (nl === -1 ? 0 : 1),
			};
		}
		if (nl === -1) break;
		i = nl + 1;
		lines++;
	}
	throw new HclParseError(`line ${line}: unterminated heredoc ${marker}`);
}

function tokenize(source: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	let line = 1;
	while (i < source.length) {
		const c = source[i] as string;
		if (c === "\n") {
			tokens.push({ kind: "newline", text: "\n", line });
			line++;
			i++;
			continue;
		}
		if (c === " " || c === "\t" || c === "\r") {
			i++;
			continue;
		}
		if (c === "#" || (c === "/" && source[i + 1] === "/")) {
			const nl = source.indexOf("\n", i);
			i = nl === -1 ? source.length : nl;
			continue;
		}
		if (c === "/" && source[i + 1] === "*") {
			const end = source.indexOf("*/", i + 2);
			if (end === -1) throw new HclParseError(`line ${line}: unterminated block comment`);
			line += source.slice(i, end).split("\n").length - 1;
			i = end + 2;
			continue;
		}
		if (c === '"') {
			const quoted = readQuoted(source, i, line);
			tokens.push({ kind: "string", text: quoted.text, line });
			i = quoted.end;
			continue;
		}
		if (c === "<" && source[i + 1] === "<") {
			const heredoc = readHeredoc(source, i, line);
			tokens.push({ kind: "string", text: heredoc.text, line });
			line += heredoc.lines;
			i = heredoc.end;
			continue;
		}
		const two = source.slice(i, i + 2);
		if (TWO_CHAR.includes(two)) {
			tokens.push({ kind: "punct", text: two, line });
			i += 2;
			continue;
		}
		if (PUNCT.has(c)) {
			tokens.push({ kind: "punct", text: c, line });
			i++;
			continue;
		}
		if (WORD.test(c)) {
			let j = i + 1;
			while (j < source.length && WORD.test(source[j] as string)) j++;
			tokens.push({ kind: "word", text: source.slice(i, j), line });
			i = j;
			continue;
		}
		throw new HclParseError(`line ${line}: unexpected character ${JSON.stringify(c)}`);
	}
	tokens.push({ kind: "punct", text: "<eof>", line });
	return tokens;
}

export type Entry = { key: string; value: string; line: number };

class Parser {
	private pos = 0;
	private depth = 0;
	constructor(private readonly tokens: Token[]) {}

	private peek(offset = 0): Token {
		const token = this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
		if (token === undefined) throw new HclParseError("empty token stream");
		return token;
	}

	private skipNewlines(): void {
		while (this.peek().kind === "newline") this.pos++;
	}

	private isPunct(text: string, offset = 0): boolean {
		const token = this.peek(offset);
		return token.kind === "punct" && token.text === text;
	}

	parseFile(entries: Entry[]): void {
		this.parseBody(entries, "", false);
		const token = this.peek();
		if (token.text !== "<eof>") throw new HclParseError(`line ${token.line}: unexpected ${token.text}`);
	}

	private parseBody(entries: Entry[], prefix: string, nested: boolean): void {
		for (;;) {
			this.skipNewlines();
			const token = this.peek();
			if (token.text === "<eof>") {
				if (nested) throw new HclParseError(`line ${token.line}: unclosed block ${prefix}`);
				return;
			}
			if (nested && this.isPunct("}")) {
				this.pos++;
				return;
			}
			if (token.kind !== "word") throw new HclParseError(`line ${token.line}: expected an attribute or block, got ${token.text}`);
			const name = token.text;
			this.pos++;
			if (this.isPunct("=") && !this.isPunct("=", 1)) {
				this.pos++;
				const value = this.parseExpression();
				entries.push({
					key: prefix === "" ? name : `${prefix}.${name}`,
					value,
					line: token.line,
				});
				this.endStatement();
				continue;
			}
			const labels: string[] = [];
			for (;;) {
				const label = this.peek();
				if (label.kind === "string") labels.push(label.text.slice(1, -1));
				else if (label.kind === "word") labels.push(label.text);
				else break;
				this.pos++;
			}
			this.skipNewlines();
			if (!this.isPunct("{")) throw new HclParseError(`line ${this.peek().line}: block ${name} has no opening brace`);
			this.pos++;
			const address = [name, ...labels].join(".");
			const path = prefix === "" ? address : `${prefix}.${address}`;
			const before = entries.length;
			this.parseBody(entries, path, true);
			if (entries.length === before) entries.push({ key: path, value: "{}", line: token.line });
		}
	}

	private endStatement(): void {
		const token = this.peek();
		if (token.kind === "newline" || token.text === "<eof>" || this.isPunct("}")) return;
		throw new HclParseError(`line ${token.line}: unexpected ${token.text} after attribute value`);
	}

	private parseExpression(): string {
		const parts: string[] = [];
		const startDepth = this.depth;
		for (;;) {
			const token = this.peek();
			if (token.text === "<eof>") {
				if (this.depth > startDepth) throw new HclParseError(`line ${token.line}: unclosed bracket in expression`);
				break;
			}
			if (token.kind === "newline") {
				if (this.depth === startDepth) break;
				this.pos++;
				continue;
			}
			if (this.isPunct("{") || this.isPunct("[") || this.isPunct("(")) this.depth++;
			if (this.isPunct("}") || this.isPunct("]") || this.isPunct(")")) {
				if (this.isPunct("}") && this.depth === startDepth) break;
				this.depth--;
				if (this.depth < startDepth) throw new HclParseError(`line ${token.line}: unexpected ${token.text}`);
			}
			if (this.isPunct(",") && this.depth === startDepth) break;
			parts.push(token.text);
			this.pos++;
		}
		if (parts.length === 0) throw new HclParseError(`line ${this.peek().line}: attribute has no value`);
		return parts.join(" ");
	}
}

function flattenJson(value: unknown, prefix: string, entries: Entry[]): void {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		const record = value as Record<string, unknown>;
		const keys = Object.keys(record);
		if (keys.length === 0 && prefix !== "") entries.push({ key: prefix, value: "{}", line: 1 });
		for (const key of keys) flattenJson(record[key], prefix === "" ? key : `${prefix}.${key}`, entries);
		return;
	}
	entries.push({ key: prefix, value: JSON.stringify(value), line: 1 });
}

export function parseConfig(file: string, source: string): Entry[] {
	const entries: Entry[] = [];
	if (file.endsWith(".json")) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(source);
		} catch (error) {
			throw new HclParseError(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new HclParseError(`${file} is not a JSON object`);
		flattenJson(parsed, "", entries);
	} else {
		try {
			new Parser(tokenize(source)).parseFile(entries);
		} catch (error) {
			if (error instanceof HclParseError) throw new HclParseError(`${file}: ${error.message}`);
			throw error;
		}
	}
	const counts = new Map<string, number>();
	return entries.map((entry) => {
		const previous = counts.get(entry.key);
		const n = previous === undefined ? 1 : previous + 1;
		counts.set(entry.key, n);
		return n === 1 ? entry : { ...entry, key: `${entry.key}#${n}` };
	});
}

const PARITY_LEAVES = new Set(["node_count", "size", "domain", "dns_name", "dns_zone", "environment"]);
const BACKEND_TAILS = new Set([
	"bucket",
	"key",
	"region",
	"profile",
	"allowed_account_ids",
	"assume_role.role_arn",
	"assume_role_with_web_identity.role_arn",
]);

function isBackendFile(file: string): boolean {
	const base = file.split("/").at(-1);
	if (base === undefined) return false;
	return base === "backend.tf" || base === "backend.tf.json" || base === "backend.hcl" || base.endsWith(".s3.tfbackend");
}

export function allowlisted(file: string, key: string): boolean {
	if (file === "revision") return true;
	const leaf = key.split(".").at(-1);
	const keyParts = key.split(".");
	const input = keyParts.length === 1 || (keyParts.length === 3 && keyParts[0] === "module");
	if (input && leaf !== undefined && PARITY_LEAVES.has(leaf)) return true;
	if (!isBackendFile(file)) return false;
	const parts = key.split(".");
	const at = parts.indexOf("backend");
	if (at === -1 || parts[at - 1] !== "terraform") return false;
	return BACKEND_TAILS.has(parts.slice(at + 2).join("."));
}

function listFiles(dir: string, base = dir): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === ".terraform") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...listFiles(full, base));
		else if (statSync(full).isFile()) out.push(relative(base, full));
		else throw new HclParseError(`${full} is neither a regular file nor a directory`);
	}
	return out.sort();
}

function isConfig(file: string): boolean {
	const base = file.split("/").at(-1);
	if (base === undefined) return false;
	return /\.(tf|tfvars)$/.test(base) || /\.(tf|tfvars)\.json$/.test(base) || base === "backend.hcl" || base.endsWith(".tfbackend");
}

type Loaded = { kind: "entries"; entries: Map<string, Entry> } | { kind: "raw"; raw: string };

function load(dir: string, file: string): Loaded {
	const source = readFileSync(join(dir, file), "utf8");
	if (!isConfig(file)) return { kind: "raw", raw: source };
	return {
		kind: "entries",
		entries: new Map(parseConfig(file, source).map((entry) => [entry.key, entry])),
	};
}

export function parityProblems(root: string): string[] {
	const left = join(root, ENVS_DIR, "preprod");
	const right = join(root, ENVS_DIR, "prod");
	const hasLeft = existsSync(left);
	const hasRight = existsSync(right);
	if (!hasLeft && !hasRight) return [];
	if (!hasLeft || !hasRight) return [`${ENVS_DIR}/${hasLeft ? "prod" : "preprod"} is missing; preprod and prod must both exist`];
	if (!statSync(left).isDirectory() || !statSync(right).isDirectory()) {
		return [`${ENVS_DIR}/preprod and ${ENVS_DIR}/prod must be directories`];
	}
	const leftFiles = listFiles(left);
	const rightFiles = listFiles(right);
	const problems: string[] = [];
	for (const file of leftFiles) if (!rightFiles.includes(file)) problems.push(`${ENVS_DIR}/prod/${file} is missing (present in preprod)`);
	for (const file of rightFiles) if (!leftFiles.includes(file)) problems.push(`${ENVS_DIR}/preprod/${file} is missing (present in prod)`);
	if (problems.length > 0) return problems;
	for (const file of leftFiles) {
		let a: Loaded;
		let b: Loaded;
		const loaded: Loaded[] = [];
		for (const [env, dir] of [
			["preprod", left],
			["prod", right],
		] as const) {
			try {
				loaded.push(load(dir, file));
			} catch (error) {
				if (!(error instanceof HclParseError)) throw error;
				problems.push(`cannot parse ${ENVS_DIR}/${env}/${error.message}`);
			}
		}
		const [parsedLeft, parsedRight] = loaded;
		if (parsedLeft === undefined || parsedRight === undefined) continue;
		a = parsedLeft;
		b = parsedRight;
		if (a.kind === "raw" || b.kind === "raw") {
			if (a.kind === "raw" && b.kind === "raw" && a.raw !== b.raw && file !== "revision") {
				problems.push(`${file}: content differs between preprod and prod`);
			}
			continue;
		}
		const keys = [...new Set([...a.entries.keys(), ...b.entries.keys()])].sort();
		for (const key of keys) {
			const x = a.entries.get(key);
			const y = b.entries.get(key);
			if (x !== undefined && y !== undefined && x.value === y.value) continue;
			if (allowlisted(file, key)) continue;
			if (x === undefined && y !== undefined) problems.push(`${file}:${y.line}: ${key} is set only in prod`);
			else if (y === undefined && x !== undefined) problems.push(`${file}:${x.line}: ${key} is set only in preprod`);
			else if (x !== undefined && y !== undefined) problems.push(`${file}:${x.line}: ${key} differs (preprod ${x.value}, prod ${y.value})`);
		}
	}
	return problems;
}
