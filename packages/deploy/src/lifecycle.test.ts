import { beforeAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ensureTools } from "../../verify/src/tools";

const repo = resolve(import.meta.dir, "../../..");
let tofu: string;
const pluginCache = mkdtempSync(join(tmpdir(), "maf-lifecycle-plugins-"));

beforeAll(async () => {
	const found = Bun.which("tofu");
	if (found !== null) tofu = found;
	else tofu = join(await ensureTools(repo, join(repo, "verify-out/tofu-lifecycle.log"), ["tofu"]), "tofu");
	const cached = join(repo, "infra/terraform/modules/aws/.terraform/providers");
	if (existsSync(cached)) {
		for (const registry of readdirSync(cached))
			for (const namespace of readdirSync(join(cached, registry)))
				for (const provider of readdirSync(join(cached, registry, namespace))) {
					const dest = join(pluginCache, registry, namespace);
					mkdirSync(dest, { recursive: true });
					symlinkSync(join(cached, registry, namespace, provider), join(dest, provider));
				}
	}
}, 120_000);

process.on("exit", () => rmSync(pluginCache, { recursive: true, force: true }));

const testFile = [
	'mock_provider "aws" {',
	'  mock_data "aws_availability_zones" { defaults = { names = ["mock-1a"] } }',
	'  mock_data "aws_ssm_parameter" { defaults = { value = "ami-0123456789abcdef0" } }',
	'  mock_data "aws_route53_zone" { defaults = { zone_id = "Z0123456789" } }',
	'  mock_resource "aws_cloudfront_distribution" {',
	'    defaults = { arn = "arn:aws:cloudfront::123456789012:distribution/MOCK", domain_name = "mock.cloudfront.net" }',
	"  }",
	'  mock_resource "aws_s3_bucket" { defaults = { arn = "arn:aws:s3:::mock-bucket" } }',
	"}",
	"variables {",
	'  region          = "us-east-1"',
	'  size            = "small"',
	'  arch            = "arm64"',
	"  ssh_public_keys = []",
	'  dns_zone        = "example.com"',
	"}",
	'run "apply" {',
	"  command = apply",
	"  variables { deletion_protection = PROTECTION }",
	"}",
	"",
].join("\n");

function cleanupAfterApply(protection: boolean): { leftover: boolean; output: string } {
	const temp = mkdtempSync(join(tmpdir(), "maf-lifecycle-"));
	try {
		const module = join(temp, "infra/terraform/modules/aws");
		const copy = (from: string, to: string) =>
			cpSync(join(repo, "infra/terraform", from), to, { recursive: true, filter: (source) => !source.split("/").includes(".terraform") });
		copy("modules/aws", module);
		copy("contract", join(temp, "infra/terraform/contract"));
		const tests = join(module, "tests");
		for (const file of readdirSync(tests)) if (file.endsWith(".tftest.hcl")) rmSync(join(tests, file));
		writeFileSync(join(tests, "lifecycle.tftest.hcl"), testFile.replace("PROTECTION", String(protection)));
		const env = { ...process.env, TF_DATA_DIR: join(temp, "data"), TF_PLUGIN_CACHE_DIR: pluginCache };
		const init = Bun.spawnSync([tofu, "init", "-backend=false", "-input=false", "-no-color"], { cwd: module, env });
		if (init.exitCode !== 0) throw new Error("tofu init failed\n" + init.stdout.toString() + init.stderr.toString());
		const result = Bun.spawnSync([tofu, "test", "-no-color"], { cwd: module, env });
		const output = result.stdout.toString() + result.stderr.toString();
		if (result.exitCode !== 0) throw new Error("tofu test failed\n" + output);
		return { leftover: existsSync(join(module, "errored_test.tfstate")), output };
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

test("prevent_destroy blocks cleanup of protected module resources", () => {
	const guarded = cleanupAfterApply(true);
	expect(guarded.output).toContain("prevent_destroy");
	expect(guarded.leftover).toBe(true);
}, 180_000);

test("deletion_protection = false lets cleanup destroy every module resource", () => {
	const open = cleanupAfterApply(false);
	expect(open.output).not.toContain("prevent_destroy");
	expect(open.leftover).toBe(false);
}, 180_000);

test.each(["sandbox", "preprod", "prod"])("%s derives deletion protection from its environment name", (env) => {
	const dir = join(repo, "infra/terraform/envs", env);
	const main = readFileSync(join(dir, "main.tf"), "utf8");
	expect(main).toContain('deletion_protection = var.environment != "sandbox"');
	const values = readFileSync(join(dir, "terraform.tfvars"), "utf8").split("\n");
	expect(values.some((line) => line.startsWith("environment") && line.trim().endsWith('"' + env + '"'))).toBe(true);
});

test("compute instances use create_before_destroy", () => {
	const compute = readFileSync(join(repo, "infra/terraform/modules/aws/compute.tf"), "utf8");
	for (const name of ["server", "agent"]) {
		const start = compute.indexOf('resource "aws_instance" "' + name + '"');
		expect(start).toBeGreaterThanOrEqual(0);
		const end = compute.indexOf("\n}\n", start);
		expect(compute.slice(start, end)).toContain("create_before_destroy = true");
	}
});
