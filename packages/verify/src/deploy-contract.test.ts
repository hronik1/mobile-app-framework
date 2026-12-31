import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkDeployPackageTypes, checkDeployWorkflows, checkSingleDeployDriver, runDeployPackageTests } from "./deploy-checks";

let root: string;

function put(file: string, content: string): void {
	const path = join(root, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function workflow(file: string, steps: unknown[]): void {
	put(`.github/workflows/${file}`, JSON.stringify({ on: "push", jobs: { release: { "runs-on": "ubuntu-24.04", steps } } }));
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "maf-deploy-lint-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("checkSingleDeployDriver", () => {
	test("passes with no drivers directory, an empty directory, or one matching driver", () => {
		expect(checkSingleDeployDriver(root)).toEqual([]);
		mkdirSync(join(root, "ops/deploy/drivers"), { recursive: true });
		put("framework.yml", "features:\n  deploy_driver: actions-argo\n");
		expect(checkSingleDeployDriver(root)).toEqual([]);
		mkdirSync(join(root, "ops/deploy/drivers/actions-argo"));
		expect(checkSingleDeployDriver(root)).toEqual([]);
	});

	test("passes without drivers or a declared deploy driver", () => {
		mkdirSync(join(root, "ops/deploy/drivers"), { recursive: true });
		expect(checkSingleDeployDriver(root)).toEqual([]);
		put("framework.yml", "features: {}");
		expect(checkSingleDeployDriver(root)).toEqual([]);
	});

	test("fails naming the driver when framework.yml is missing", () => {
		mkdirSync(join(root, "ops/deploy/drivers/actions-argo"), { recursive: true });
		expect(checkSingleDeployDriver(root)).toEqual(["framework.yml missing; cannot match driver actions-argo"]);
	});

	test("fails when a driver exists and framework.yml does not declare a valid features.deploy_driver", () => {
		mkdirSync(join(root, "ops/deploy/drivers/actions-argo"), { recursive: true });
		put("framework.yml", "features: {}");
		expect(checkSingleDeployDriver(root)).toEqual(["framework.yml: features.deploy_driver is missing; cannot match driver actions-argo"]);
		put("framework.yml", 'features: { deploy_driver: "" }');
		expect(checkSingleDeployDriver(root)).toEqual(['framework.yml: features.deploy_driver must be a non-empty string, got ""']);
		put("framework.yml", "features: { deploy_driver: null }");
		expect(checkSingleDeployDriver(root)).toEqual(["framework.yml: features.deploy_driver must be a non-empty string, got null"]);
	});

	test("fails naming every driver when there are several", () => {
		mkdirSync(join(root, "ops/deploy/drivers/actions-argo"), { recursive: true });
		mkdirSync(join(root, "ops/deploy/drivers/octopus"), { recursive: true });
		expect(checkSingleDeployDriver(root)).toEqual([
			"ops/deploy/drivers: expected at most one deploy driver, found 2: actions-argo, octopus",
			"framework.yml missing; cannot match driver actions-argo, octopus",
		]);
	});

	test("fails when the driver differs from framework.yml", () => {
		mkdirSync(join(root, "ops/deploy/drivers/octopus"), { recursive: true });
		put("framework.yml", "features: { deploy_driver: actions-argo }");
		expect(checkSingleDeployDriver(root)).toEqual([
			'ops/deploy/drivers/octopus: driver does not match framework.yml features.deploy_driver "actions-argo"',
		]);
		put("framework.yml", "features: { deploy_driver: 3 }");
		expect(checkSingleDeployDriver(root)).toEqual(["framework.yml: features.deploy_driver must be a non-empty string, got 3"]);
	});
});

describe("checkDeployWorkflows", () => {
	test("passes without deploy workflows and ignores other workflows", () => {
		expect(checkDeployWorkflows(root)).toEqual([]);
		workflow("pre-commit.yml", [{ run: "helm upgrade app chart" }]);
		workflow("verify-deploy.yml", [{ run: "kubectl get pods" }]);
		expect(checkDeployWorkflows(root)).toEqual([]);
	});

	test("accepts deploy and verify commands with env assignments and quoted separators", () => {
		workflow("deploy.yml", [
			{ uses: "actions/checkout@v7.0.1" },
			{
				name: "Promote",
				shell: "bash",
				run: [
					"# release",
					"",
					'IMAGE="a;b" ./deploy promote preprod "$IMAGE" && ./verify deploy --static',
					'./deploy status "ci|x" || ./deploy rollback ci # restore',
					"./deploy \\\n  plan ci; ./verify api",
					'./deploy promote ci "' + "$" + '{{ needs.build.outputs.digest }}"',
				].join("\n"),
			},
		]);
		workflow("deploy-status.yaml", [{ run: "./deploy status prod" }]);
		expect(checkDeployWorkflows(root)).toEqual([]);
	});

	test("accepts allowlisted checkout, runtime setup, and OIDC actions with tags or commit SHAs", () => {
		workflow("deploy.yml", [
			{ uses: "actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683" },
			{ uses: "oven-sh/setup-bun@v2.2.0" },
			{ parallel: [{ uses: "astral-sh/setup-uv@v10.3.2" }, { uses: "aws-actions/configure-aws-credentials@v5" }] },
			{ run: "./deploy status ci" },
		]);
		expect(checkDeployWorkflows(root)).toEqual([]);
	});

	test("rejects actions outside the allowlist", () => {
		workflow("deploy.yaml", [{ name: "Release", uses: "some-org/deploy-action@v1" }]);
		expect(checkDeployWorkflows(root)).toEqual([
			'.github/workflows/deploy.yaml: job release: step Release: action "some-org/deploy-action@v1" is not allowed; allowed actions are actions/checkout, oven-sh/setup-bun, astral-sh/setup-uv, aws-actions/configure-aws-credentials (with @ref)',
		]);
		for (const uses of [
			"actions/checkout",
			"actions/checkout@",
			"actions/checkout-evil@v1",
			"actions/checkout/subpath@v1",
			"actions/checkout@v1@v2",
			"./.github/actions/deploy",
			"docker://alpine:latest",
		]) {
			workflow("deploy.yml", [{ parallel: [{ uses }] }]);
			expect(checkDeployWorkflows(root).join("\n")).toContain("is not allowed");
		}
		workflow("deploy.yml", [{ run: "./deploy status ci", uses: "some-org/deploy-action@v1" }]);
		expect(checkDeployWorkflows(root).join("\n")).toContain("expected only one of run, uses, or parallel");
	});

	test("rejects forbidden commands and names the workflow, job, and step", () => {
		workflow("deploy-prod.yml", [
			{ name: "Helm", run: "helm upgrade app chart" },
			{ run: "./deploy plan prod && kubectl apply -f app.yaml" },
			{ run: "./deploy status prod | sh" },
		]);
		expect(checkDeployWorkflows(root)).toEqual([
			".github/workflows/deploy-prod.yml: job release: step Helm: command [helm upgrade app chart] must invoke ./deploy or ./verify",
			".github/workflows/deploy-prod.yml: job release: step 1: command [kubectl apply -f app.yaml] must invoke ./deploy or ./verify",
			".github/workflows/deploy-prod.yml: job release: step 2: command [sh] must invoke ./deploy or ./verify",
		]);
	});

	test("rejects other commands and hidden shell execution", () => {
		const bad = [
			"tofu apply",
			"curl https://example.com",
			'bash -c "./deploy status ci"',
			"./deployevil status ci",
			"./deploy status ci & kubectl get pods",
			"./deploy status ci; true",
			'./deploy status "$(kubectl get pods)"',
			"./deploy status > out.txt",
			"./deploy status <(kubectl get pods)",
			'./deploy status "ci',
			"FOO=bar",
			"./deploy status " + "$" + "'" + "a" + "'",
			"./deploy status " + "$" + "{{ inputs.env }}",
		];
		for (const command of bad) {
			workflow("deploy.yaml", [{ run: command }]);
			expect(checkDeployWorkflows(root).length).toBeGreaterThan(0);
		}
		workflow("deploy.yaml", [{ parallel: [{ run: "kubectl get pods" }] }]);
		expect(checkDeployWorkflows(root).join("\n")).toContain("kubectl get pods");
		workflow("deploy.yaml", [{ shell: "python", run: "./deploy status ci" }]);
		expect(checkDeployWorkflows(root).join("\n")).toContain('unsupported shell "python"');
		put(".github/workflows/deploy.yaml", "jobs: [");
		expect(checkDeployWorkflows(root).join("\n")).toContain(".github/workflows/deploy.yaml:");
		put(".github/workflows/deploy.yaml", JSON.stringify({ jobs: { release: { uses: "./.github/workflows/verify.yml" } } }));
		expect(checkDeployWorkflows(root).join("\n")).toContain("must be a local deploy workflow");
	});
});

describe("runDeployPackageTests", () => {
	test("passes and logs when there are no test files", async () => {
		const log = join(root, "deploy.log");
		const stderr = spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(await runDeployPackageTests(root, log)).toEqual([]);
			mkdirSync(join(root, "packages/deploy/src"), { recursive: true });
			expect(await runDeployPackageTests(root, log)).toEqual([]);
		} finally {
			stderr.mockRestore();
		}
		expect(readFileSync(log, "utf8")).toBe("packages/deploy: 0 test files\npackages/deploy: 0 test files\n");
		expect(await checkDeployPackageTypes(root, log)).toEqual([]);
	});

	test("runs nested tests and reports failures and passes", async () => {
		put("packages/deploy/src/helper.ts", 'throw new Error("helper must not run");');
		put(
			"packages/deploy/src/nested/conformance.test.ts",
			'import { expect, test } from "bun:test";\ntest("conformance", () => expect(1).toBe(2));\n',
		);
		const failed = await runDeployPackageTests(root);
		expect(failed).toHaveLength(1);
		expect(failed[0]).toContain("conformance");
		expect(failed[0]).toContain("bun test exited 1");

		put(
			"packages/deploy/src/nested/conformance.test.ts",
			'import { expect, test } from "bun:test";\ntest("conformance", () => expect(1).toBe(1));\n',
		);
		const log = join(root, "deploy.log");
		expect(await runDeployPackageTests(root, log)).toEqual([]);
		expect(readFileSync(log, "utf8")).toContain("packages/deploy: 1 test files");
	});
});

test("checkDeployPackageTypes reports type errors", async () => {
	put("packages/deploy/tsconfig.json", readFileSync(join(import.meta.dir, "../../deploy/tsconfig.json"), "utf8"));
	put("packages/deploy/src/cli.ts", 'export const value: number = "wrong";');
	const repo = join(import.meta.dir, "../../..");
	symlinkSync(join(repo, "node_modules"), join(root, "node_modules"));
	const problems = await checkDeployPackageTypes(root, join(root, "deploy.log"));
	expect(problems.join("\n")).toContain("Type 'string' is not assignable to type 'number'.");
	put("packages/deploy/src/cli.ts", "export const value: number = 1;");
	expect(await checkDeployPackageTypes(root, join(root, "deploy.log"))).toEqual([]);
}, 30000);

test("checkDeployPackageTypes reports type errors when only a driver has TypeScript", async () => {
	put("packages/deploy/tsconfig.json", readFileSync(join(import.meta.dir, "../../deploy/tsconfig.json"), "utf8"));
	mkdirSync(join(root, "packages/deploy/src"), { recursive: true });
	put("ops/deploy/drivers/actions-argo/index.ts", 'export const value: number = "wrong";');
	symlinkSync(join(import.meta.dir, "../../../node_modules"), join(root, "node_modules"));
	const log = join(root, "deploy.log");
	const problems = await checkDeployPackageTypes(root, log);
	expect(problems).toHaveLength(1);
	expect(problems.join("\n")).toContain("ops/deploy/drivers/actions-argo/index.ts");
	expect(problems.join("\n")).toContain("Type 'string' is not assignable to type 'number'.");
	put("ops/deploy/drivers/actions-argo/index.ts", "export const value: number = 1;");
	expect(await checkDeployPackageTypes(root, log)).toEqual([]);
}, 30000);
