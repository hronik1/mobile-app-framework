import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProbes } from "./cloud";
import {
	CONTRACT_DOC,
	checkPlanJson,
	contractFreshness,
	IAM_PROBES,
	iamProbeProblems,
	moduleDirs,
	NETWORK_PROBES,
	networkProbeProblems,
	parseLiveConfig,
	parsePlanRequest,
	renderContract,
} from "./cloud-checks";

const change = (address: string, actions: string[]) => ({ address, change: { actions } });

describe("checkPlanJson", () => {
	test("passes create, update, no-op, and read", () => {
		expect(
			checkPlanJson({
				resource_changes: [change("a.b", ["create"]), change("a.c", ["update"]), change("a.d", ["no-op"]), change("a.e", ["read"])],
			}),
		).toEqual([]);
	});

	test("fails delete and both replace orders, naming the address", () => {
		expect(checkPlanJson({ resource_changes: [change("aws_instance.node", ["delete"])] })).toEqual([
			"aws_instance.node: unexpected delete (delete)",
		]);
		expect(checkPlanJson({ resource_changes: [change("aws_instance.node", ["delete", "create"])] })).toEqual([
			"aws_instance.node: unexpected replace (delete, create)",
		]);
		expect(checkPlanJson({ resource_changes: [change("aws_s3_bucket.b", ["create", "delete"])] })).toEqual([
			"aws_s3_bucket.b: unexpected replace (create, delete)",
		]);
	});

	test("passes a destroy that is explicitly allowed", () => {
		expect(checkPlanJson({ resource_changes: [change("aws_instance.node", ["delete"])] }, ["aws_instance.node"])).toEqual([]);
	});

	test("passes a plan with no resource changes, which omits resource_changes", () => {
		expect(checkPlanJson({ format_version: "1.2", output_changes: {} })).toEqual([]);
	});

	test("fails at the boundary when the plan lacks resource_changes or an address", () => {
		expect(() => checkPlanJson({})).toThrow("plan JSON has no resource_changes");
		expect(() => checkPlanJson({ resource_changes: [{ change: { actions: ["delete"] } }] })).toThrow(
			"plan JSON resource change has no address",
		);
		expect(() => checkPlanJson({ resource_changes: [{ address: "a.b", change: {} }] })).toThrow("plan JSON a.b has no change.actions");
	});
});

describe("contract", () => {
	const source =
		"inputs:\n  region:\n    type: string\n    required: true\n    description: Cloud region\noutputs:\n  node_ip:\n    type: string\n    description: Public node address\n";

	test("renders a stable doc and detects a stale or missing one", async () => {
		const root = mkdtempSync(join(tmpdir(), "contract-"));
		expect(await contractFreshness(root)).toEqual([]);
		mkdirSync(join(root, "infra/terraform/contract"), { recursive: true });
		expect(await contractFreshness(root)).toEqual(["infra/terraform/contract/contract.yaml is missing"]);
		writeFileSync(join(root, "infra/terraform/contract/contract.yaml"), source);
		expect(await contractFreshness(root)).toEqual([`${CONTRACT_DOC} is missing; generate it from infra/terraform/contract/contract.yaml`]);
		const doc = renderContract(source);
		expect(doc).toBe(
			`# Cloud module contract

Generated from \`contract.yaml\`. Do not edit.

A new cloud goes in a sibling \`modules/<cloud>/\` that passes the same contract test and \`./verify cloud\` on that cloud before it counts as supported.

## Inputs

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| \`region\` | \`string\` | yes | Cloud region |

## Outputs

| Name | Type | Description |
| --- | --- | --- |
| \`node_ip\` | \`string\` | Public node address |
`,
		);
		writeFileSync(join(root, CONTRACT_DOC), doc);
		expect(await contractFreshness(root)).toEqual([]);
		writeFileSync(join(root, CONTRACT_DOC), `${doc}stale\n`);
		expect(await contractFreshness(root)).toEqual([`${CONTRACT_DOC} is stale; regenerate it from infra/terraform/contract/contract.yaml`]);
	});

	test("names a missing contract template placeholder", () => {
		const template = readFileSync(new URL("../templates/CONTRACT.md.tmpl", import.meta.url), "utf8");
		for (const placeholder of ["{{inputs}}", "{{outputs}}"]) {
			expect(() => renderContract(source, template.replace(placeholder, ""))).toThrow(
				`packages/verify/templates/CONTRACT.md.tmpl is missing placeholder ${placeholder}`,
			);
		}
	});

	test("names a missing contract field", () => {
		expect(() => renderContract("inputs:\n  region:\n    type: string\n    required: true\noutputs: {}\n")).toThrow(
			"inputs.region has no description",
		);
		expect(() => renderContract("outputs: {}\n")).toThrow("has no inputs mapping");
	});

	test("lists module directories when present", () => {
		const root = mkdtempSync(join(tmpdir(), "modules-"));
		expect(moduleDirs(root)).toEqual([]);
		mkdirSync(join(root, "infra/terraform/modules/aws"), { recursive: true });
		expect(moduleDirs(root)).toEqual(["infra/terraform/modules/aws"]);
	});
});

describe("live config", () => {
	test("names the missing flag or env var", () => {
		expect(() => parseLiveConfig([], {})).toThrow("missing --env");
		expect(() => parseLiveConfig(["--env"], {})).toThrow("--env needs a value");
		expect(() => parseLiveConfig(["--env", "prod"], {})).toThrow("--env must be sandbox or preprod, got prod");
		expect(() => parseLiveConfig(["--env", "sandbox"], { AWS_REGION: "us-east-1" })).toThrow("missing AWS_ROLE_ARN");
		expect(() => parseLiveConfig(["--env", "sandbox"], { AWS_ROLE_ARN: "arn", AWS_REGION: " " })).toThrow("missing AWS_REGION");
	});

	test("accepts sandbox and preprod with role and region", () => {
		expect(parseLiveConfig(["--env", "preprod"], { AWS_ROLE_ARN: "role", AWS_REGION: "us-east-1" })).toEqual({
			env: "preprod",
			roleArn: "role",
			region: "us-east-1",
		});
	});

	test("parses a plan request", () => {
		expect(parsePlanRequest([])).toBeUndefined();
		expect(parsePlanRequest(["--plan", "p.json", "--allow-destroy", "a.b"])).toEqual({ path: "p.json", allowed: ["a.b"] });
		expect(() => parsePlanRequest(["--allow-destroy", "a.b"])).toThrow("--allow-destroy needs --plan");
	});
});

describe("probes", () => {
	const network = () => new Map(NETWORK_PROBES.map((probe) => [probe.name, probe.expect]));
	const iam = () => new Map(IAM_PROBES.map((probe) => [`${probe.role}: ${probe.action}`, probe.expect]));

	test("passes when every probe matches its expectation", async () => {
		expect(await runProbes({ network: async () => network(), iam: async () => iam() })).toEqual([]);
	});

	test("fails when a closed port is open, an open port is closed, or a result is missing", () => {
		const open = network();
		open.set("kubernetes api from internet", "open");
		open.set("web https", "closed");
		open.delete("temporal from internet");
		expect(networkProbeProblems(open)).toEqual([
			"web https: expected open, observed closed",
			"kubernetes api from internet: expected closed, observed open",
			"temporal from internet: no result",
		]);
	});

	test("fails when a denied IAM action succeeds or IMDS is reachable", async () => {
		const observed = iam();
		observed.set("api: write backups prefix", "allowed");
		observed.set("app pod: read node role credentials from IMDS", "allowed");
		expect(iamProbeProblems(observed)).toEqual([
			"api: write backups prefix: expected denied, observed allowed",
			"app pod: read node role credentials from IMDS: expected denied, observed allowed",
		]);
		expect(await runProbes({ network: async () => network(), iam: async () => observed })).toHaveLength(2);
	});
});
