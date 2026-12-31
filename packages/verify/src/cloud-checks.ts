import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isRecord } from "./deploy-checks";
import { SetupError } from "./errors";

const CONTRACT = "infra/terraform/contract/contract.yaml";
export const CONTRACT_DOC = "infra/terraform/contract/CONTRACT.md";
const MODULES = "infra/terraform/modules";

type Field = { name: string; type: string; required?: boolean; description: string };

function fields(section: string, value: unknown, withRequired: boolean): Field[] {
	if (!isRecord(value)) throw new SetupError(`${CONTRACT} has no ${section} mapping`);
	return Object.entries(value).map(([name, spec]) => {
		if (!isRecord(spec)) throw new SetupError(`${CONTRACT} ${section}.${name} is not a mapping`);
		if (typeof spec.type !== "string") throw new SetupError(`${CONTRACT} ${section}.${name} has no type`);
		if (typeof spec.description !== "string") throw new SetupError(`${CONTRACT} ${section}.${name} has no description`);
		if (withRequired && typeof spec.required !== "boolean") throw new SetupError(`${CONTRACT} ${section}.${name} has no required flag`);
		return { name, type: spec.type, required: withRequired ? spec.required === true : undefined, description: spec.description };
	});
}

const CONTRACT_TEMPLATE = "packages/verify/templates/CONTRACT.md.tmpl";

function loadContractTemplate(): string {
	try {
		return readFileSync(new URL("../templates/CONTRACT.md.tmpl", import.meta.url), "utf8");
	} catch (error) {
		throw new SetupError(`cannot read ${CONTRACT_TEMPLATE}: ${String(error)}`);
	}
}

export function renderContract(source: string, template: string = loadContractTemplate()): string {
	for (const placeholder of ["{{inputs}}", "{{outputs}}"]) {
		if (!template.includes(placeholder)) throw new SetupError(`${CONTRACT_TEMPLATE} is missing placeholder ${placeholder}`);
	}
	const parsed: unknown = Bun.YAML.parse(source);
	if (!isRecord(parsed)) throw new SetupError(`${CONTRACT} is not a YAML mapping`);
	const inputs = fields("inputs", parsed.inputs, true);
	const outputs = fields("outputs", parsed.outputs, false);
	const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");
	const inputRows = inputs
		.map((f) => `| \`${f.name}\` | \`${cell(f.type)}\` | ${f.required ? "yes" : "no"} | ${cell(f.description)} |`)
		.join("\n");
	const outputRows = outputs.map((f) => `| \`${f.name}\` | \`${cell(f.type)}\` | ${cell(f.description)} |`).join("\n");
	return template.replace(
		/^[{][{](inputs|outputs)[}][}]\n|[{][{](inputs|outputs)[}][}]/gm,
		(_match, lineSection: string | undefined, inlineSection: string | undefined) => {
			const value = lineSection === "inputs" || inlineSection === "inputs" ? inputRows : outputRows;
			if (lineSection === undefined) return value;
			return value.length === 0 ? value : `${value}\n`;
		},
	);
}

export async function contractFreshness(root: string): Promise<string[]> {
	if (!existsSync(`${root}/${CONTRACT}`)) {
		return existsSync(`${root}/infra/terraform`) ? [`${CONTRACT} is missing`] : [];
	}
	const expected = renderContract(await Bun.file(`${root}/${CONTRACT}`).text());
	const doc = Bun.file(`${root}/${CONTRACT_DOC}`);
	if (!(await doc.exists())) return [`${CONTRACT_DOC} is missing; generate it from ${CONTRACT}`];
	if ((await doc.text()) !== expected) return [`${CONTRACT_DOC} is stale; regenerate it from ${CONTRACT}`];
	return [];
}

export function moduleDirs(root: string): string[] {
	const dir = `${root}/${MODULES}`;
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => `${MODULES}/${entry.name}`)
		.sort();
}

export function checkPlanJson(plan: unknown, allowed: readonly string[] = []): string[] {
	if (!isRecord(plan)) throw new SetupError("plan JSON is not an object");
	const changes = plan.resource_changes;
	if (changes === undefined && typeof plan.format_version === "string") return [];
	if (changes === undefined) throw new SetupError("plan JSON has no resource_changes");
	if (!Array.isArray(changes)) throw new SetupError("plan JSON resource_changes is not a list");
	const problems: string[] = [];
	for (const item of changes) {
		if (!isRecord(item) || typeof item.address !== "string") throw new SetupError("plan JSON resource change has no address");
		const change = item.change;
		if (!isRecord(change) || !Array.isArray(change.actions) || !change.actions.every((action) => typeof action === "string")) {
			throw new SetupError(`plan JSON ${item.address} has no change.actions`);
		}
		const actions = change.actions as string[];
		const key = actions.join(",");
		const replace = key === "delete,create" || key === "create,delete";
		const destroy = actions.includes("delete");
		if ((replace || destroy) && !allowed.includes(item.address)) {
			problems.push(`${item.address}: unexpected ${replace ? "replace" : "delete"} (${actions.join(", ")})`);
		}
	}
	return problems;
}

type CloudEnv = "sandbox" | "preprod";

export type LiveConfig = { env: CloudEnv; roleArn: string; region: string };

export type PlanRequest = { path: string; allowed: string[] };

function optionValue(args: string[], index: number, flag: string): string {
	const value = args[index + 1];
	if (value === undefined || value.startsWith("--")) throw new SetupError(`${flag} needs a value`);
	return value;
}

export function parsePlanRequest(args: string[]): PlanRequest | undefined {
	let path: string | undefined;
	const allowed: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--plan") path = optionValue(args, i, "--plan");
		if (args[i] === "--allow-destroy") allowed.push(optionValue(args, i, "--allow-destroy"));
	}
	if (path === undefined && allowed.length > 0) throw new SetupError("--allow-destroy needs --plan");
	return path === undefined ? undefined : { path, allowed };
}

function requiredEnv(env: Record<string, string | undefined>, name: string): string {
	const value = env[name];
	if (value === undefined || value.trim() === "") throw new SetupError(`missing ${name}`);
	return value;
}

export function parseLiveConfig(args: string[], env: Record<string, string | undefined>): LiveConfig {
	const index = args.indexOf("--env");
	if (index === -1) throw new SetupError("missing --env (sandbox or preprod); pass it after --");
	const name = optionValue(args, index, "--env");
	if (name !== "sandbox" && name !== "preprod") throw new SetupError(`--env must be sandbox or preprod, got ${name}`);
	return { env: name, roleArn: requiredEnv(env, "AWS_ROLE_ARN"), region: requiredEnv(env, "AWS_REGION") };
}

export type Reach = "open" | "closed";

export type NetworkProbe = { name: string; from: string; protocol: "tcp" | "udp"; port: number; expect: Reach };

export const NETWORK_PROBES: readonly NetworkProbe[] = [
	{ name: "web http", from: "outside", protocol: "tcp", port: 80, expect: "open" },
	{ name: "web https", from: "outside", protocol: "tcp", port: 443, expect: "open" },
	{ name: "kubernetes api from internet", from: "outside", protocol: "tcp", port: 6443, expect: "closed" },
	{ name: "kubelet from internet", from: "outside", protocol: "tcp", port: 10250, expect: "closed" },
	{ name: "flannel vxlan from internet", from: "outside", protocol: "udp", port: 8472, expect: "closed" },
	{ name: "postgres from internet", from: "outside", protocol: "tcp", port: 5432, expect: "closed" },
	{ name: "flagd from internet", from: "outside", protocol: "tcp", port: 8015, expect: "closed" },
	{ name: "temporal from internet", from: "outside", protocol: "tcp", port: 7233, expect: "closed" },
	{ name: "kubernetes api between nodes", from: "agent", protocol: "tcp", port: 6443, expect: "open" },
	{ name: "kubelet between nodes", from: "peer", protocol: "tcp", port: 10250, expect: "open" },
	{ name: "flannel vxlan between nodes", from: "peer", protocol: "udp", port: 8472, expect: "open" },
];

export type Access = "allowed" | "denied";

export type IamProbe = { role: string; action: string; expect: Access };

export const IAM_PROBES: readonly IamProbe[] = [
	{ role: "api", action: "read uploads prefix", expect: "allowed" },
	{ role: "api", action: "write uploads prefix", expect: "allowed" },
	{ role: "api", action: "read backups prefix", expect: "denied" },
	{ role: "api", action: "write backups prefix", expect: "denied" },
	{ role: "api", action: "delete backups", expect: "denied" },
	{ role: "cnpg-backup", action: "write backups prefix", expect: "allowed" },
	{ role: "cnpg-backup", action: "write outside backups prefix", expect: "denied" },
	{ role: "cnpg-backup", action: "delete outside backups prefix", expect: "denied" },
	{ role: "cnpg-backup", action: "touch uploads", expect: "denied" },
	{ role: "app pod", action: "read node role credentials from IMDS", expect: "denied" },
];

export function networkProbeProblems(observed: ReadonlyMap<string, Reach>): string[] {
	return NETWORK_PROBES.flatMap((probe) => {
		const got = observed.get(probe.name);
		if (got === undefined) return [`${probe.name}: no result`];
		return got === probe.expect ? [] : [`${probe.name}: expected ${probe.expect}, observed ${got}`];
	});
}

export function iamProbeProblems(observed: ReadonlyMap<string, Access>): string[] {
	return IAM_PROBES.flatMap((probe) => {
		const key = `${probe.role}: ${probe.action}`;
		const got = observed.get(key);
		if (got === undefined) return [`${key}: no result`];
		return got === probe.expect ? [] : [`${key}: expected ${probe.expect}, observed ${got}`];
	});
}

export function hasModuleTests(moduleDir: string): boolean {
	const dir = `${moduleDir}/tests`;
	if (!existsSync(dir)) return false;
	return readdirSync(dir).some((name) => name.endsWith(".tftest.hcl"));
}
