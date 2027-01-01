import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { allowlisted, parityProblems, parseConfig } from "./infra-parity";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Files = Record<string, string>;

function repo(preprod: Files | undefined, prod: Files | undefined): string {
	const root = mkdtempSync(join(tmpdir(), "maf-parity-"));
	roots.push(root);
	for (const [env, files] of [
		["preprod", preprod],
		["prod", prod],
	] as const) {
		if (files === undefined) continue;
		for (const [name, content] of Object.entries(files)) {
			const path = join(root, "infra/terraform/envs", env, name);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, content);
		}
	}
	return root;
}

const MAIN = `module "aws" {
  source      = "../../modules/aws"
  region      = "us-east-1"
  size        = "small"
  node_count  = 1
  dns_zone    = "example.com"
  environment = "preprod"
}
`;

const BACKEND = `terraform {
  backend "s3" {
    bucket = "state-preprod"
    key    = "preprod/terraform.tfstate"
    region = "us-east-1"
  }
}
`;

function base(env: string): Files {
	return {
		"main.tf": MAIN.replace('environment = "preprod"', `environment = "${env}"`),
		"backend.tf": BACKEND.replaceAll("preprod", env),
		"terraform.tfvars": `node_count = 1\nsize = "small"\n`,
		revision: `${env}-sha\n`,
	};
}

describe("parityProblems", () => {
	test("passes when neither env directory exists", () => {
		const root = mkdtempSync(join(tmpdir(), "maf-parity-"));
		roots.push(root);
		expect(parityProblems(root)).toEqual([]);
	});

	test("fails when only one of preprod or prod exists", () => {
		expect(parityProblems(repo(base("preprod"), undefined))).toEqual([expect.stringContaining("envs/prod is missing")]);
		expect(parityProblems(repo(undefined, base("prod")))).toEqual([expect.stringContaining("envs/preprod is missing")]);
	});

	test("passes identical envs and allowlisted differences", () => {
		const preprod = base("preprod");
		const prod = base("prod");
		prod["main.tf"] = (prod["main.tf"] as string)
			.replace("node_count  = 1", "node_count  = 3")
			.replace('size        = "small"', 'size        = "large"')
			.replace('dns_zone    = "example.com"', 'dns_zone    = "prod.example.com"');
		prod["terraform.tfvars"] = 'node_count = 5\nsize = "medium"\n';
		prod.revision = "other-sha\n";
		expect(parityProblems(repo(preprod, prod))).toEqual([]);
	});

	test("fails an unallowlisted module argument, naming file and key", () => {
		const prod = base("prod");
		prod["main.tf"] = (prod["main.tf"] as string).replace('region      = "us-east-1"', 'region      = "eu-west-1"');
		expect(parityProblems(repo(base("preprod"), prod))).toEqual([
			'main.tf:3: module.aws.region differs (preprod "us-east-1", prod "eu-west-1")',
		]);
	});

	test("fails an unallowlisted tfvars key and a key set on one side only", () => {
		const prod = base("prod");
		prod["terraform.tfvars"] = 'node_count = 1\nsize = "small"\nk3s_version = "v1.34.1+k3s1"\n';
		expect(parityProblems(repo(base("preprod"), prod))).toEqual(["terraform.tfvars:3: k3s_version is set only in prod"]);
	});

	test("does not treat a resource attribute named domain as the env domain", () => {
		const preprod = {
			...base("preprod"),
			"extra.tf": 'resource "aws_eip" "server" {\n  domain = "vpc"\n}\n',
		};
		const prod = {
			...base("prod"),
			"extra.tf": 'resource "aws_eip" "server" {\n  domain = "standard"\n}\n',
		};
		expect(parityProblems(repo(preprod, prod))).toEqual([expect.stringContaining("resource.aws_eip.server.domain differs")]);
	});

	test("fails an unallowlisted backend setting but allows bucket, key, and region", () => {
		const prod = base("prod");
		prod["backend.tf"] = (prod["backend.tf"] as string).replace('region = "us-east-1"', 'region = "us-east-1"\n    encrypt = false');
		expect(parityProblems(repo(base("preprod"), prod))).toEqual(["backend.tf:6: terraform.backend.s3.encrypt is set only in prod"]);
	});

	test("fails when the file sets differ", () => {
		const prod = base("prod");
		prod["outputs.tf"] = 'output "x" { value = 1 }\n';
		expect(parityProblems(repo(base("preprod"), prod))).toEqual([expect.stringContaining("envs/preprod/outputs.tf is missing")]);
	});

	test("fails closed on malformed HCL and tfvars", () => {
		const broken = base("prod");
		broken["main.tf"] = 'module "aws" {\n  source = "../../modules/aws"\n';
		expect(parityProblems(repo(base("preprod"), broken))).toEqual([expect.stringContaining("unclosed block")]);
		const badVars = base("prod");
		badVars["terraform.tfvars"] = "node_count = \n";
		expect(parityProblems(repo(base("preprod"), badVars))).toEqual([expect.stringContaining("attribute has no value")]);
		const badJson = { ...base("prod"), "x.tfvars.json": "{nope" };
		const badJsonLeft = { ...base("preprod"), "x.tfvars.json": "{}" };
		expect(parityProblems(repo(badJsonLeft, badJson))).toEqual([expect.stringContaining("not valid JSON")]);
	});

	test("ignores comments and formatting", () => {
		const prod = base("prod");
		prod["main.tf"] = `# prod module\n${(prod["main.tf"] as string).replaceAll("  ", "    ")}`;
		expect(parityProblems(repo(base("preprod"), prod))).toEqual([]);
	});
});

describe("heredoc and partial backend parity", () => {
	test("compares attributes immediately following a heredoc", () => {
		const config = (nodes: number, region: string) => ({
			"main.tf": `module "aws" {\nuser_data = <<-EOT\nhello\nEOT\nnode_count = ${nodes}\nregion = "${region}"\n}\n`,
		});
		const left = config(1, "us-east-1");
		expect(parityProblems(repo(left, config(1, "us-east-1")))).toEqual([]);
		expect(parityProblems(repo(left, config(3, "us-east-1")))).toEqual([]);
		expect(parityProblems(repo(left, config(1, "eu-west-1")))).toEqual([
			'main.tf:6: module.aws.region differs (preprod "us-east-1", prod "eu-west-1")',
		]);
	});

	for (const file of ["backend.hcl", "state.s3.tfbackend"]) {
		test(`allows only backend identity differences in ${file}`, () => {
			const keys = ["bucket", "key", "region", "profile", "allowed_account_ids"];
			const config = (env: string, rejected: string, value: string) => ({
				[file]: [...keys.map((key) => `${key} = "${env}"`), `${rejected} = ${value}`, ""].join("\n"),
			});
			for (const rejected of ["encrypt", "node_count"]) {
				const left = config("preprod", rejected, "false");
				expect(parityProblems(repo(left, config("prod", rejected, "false")))).toEqual([]);
				expect(parityProblems(repo(left, config("prod", rejected, "true")))).toEqual([
					`${file}:6: ${rejected} differs (preprod false, prod true)`,
				]);
			}
		});
	}
});

describe("parseConfig", () => {
	test("ends a heredoc attribute at the closing marker", () => {
		for (const newline of ["\n", "\r\n"]) {
			const source = ["locals {", "doc = <<-EOT", "hello", "EOT", "next = true", "}", ""].join(newline);
			expect(parseConfig("main.tf", source).slice(1)).toEqual([{ key: "locals.next", value: "true", line: 5 }]);
		}
		expect(parseConfig("main.tf", "doc = <<EOT\nhello\nEOT").map((entry) => entry.key)).toEqual(["doc"]);
	});

	test("reads heredocs, nested blocks, and interpolations", () => {
		const entries = parseConfig(
			"main.tf",
			`locals {\n  doc = <<-EOT\n    hello \${name}\n  EOT\n}\nresource "a" "b" {\n  lifecycle {\n    prevent_destroy = true\n  }\n}\n`,
		);
		expect(entries.map((entry) => entry.key)).toEqual(["locals.doc", "resource.a.b.lifecycle.prevent_destroy"]);
	});

	test("rejects duplicate keys and unterminated strings", () => {
		expect(parseConfig("a.tf", "ingress {\n  port = 1\n}\ningress {\n  port = 2\n}\n").map((entry) => entry.key)).toEqual([
			"ingress.port",
			"ingress.port#2",
		]);
		expect(() => parseConfig("a.tf", 'x = "abc\n')).toThrow("unterminated string");
	});
});

describe("allowlisted", () => {
	test("allows only inputs, backend identity, and revision", () => {
		expect(allowlisted("backend.tf", "bucket")).toBe(false);
		expect(allowlisted("main.tf", "bucket")).toBe(false);
		expect(allowlisted("backend.hcl", "assume_role.role_arn")).toBe(true);
		expect(allowlisted("terraform.tfvars", "node_count")).toBe(true);
		expect(allowlisted("main.tf", "module.aws.size")).toBe(true);
		expect(allowlisted("main.tf", "resource.aws_eip.server.domain")).toBe(false);
		expect(allowlisted("backend.tf", "terraform.backend.s3.bucket")).toBe(true);
		expect(allowlisted("backend.tf", "terraform.backend.s3.encrypt")).toBe(false);
		expect(allowlisted("main.tf", "terraform.backend.s3.bucket")).toBe(false);
		expect(allowlisted("revision", "anything")).toBe(true);
	});
});
