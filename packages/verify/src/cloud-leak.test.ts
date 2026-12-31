import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudLeaks, LEAK_PATTERNS, leakProblems, leakScanFiles } from "./cloud-leak";

describe("leakProblems", () => {
	test("passes files without AWS identifiers", () => {
		expect(
			leakProblems({
				"backend/app/main.py": "from app.storage import s3_storage\n",
				"mobile/src/client/sdk.gen.ts": "export const sdk = 1;\n",
			}),
		).toEqual([]);
	});

	test("flags every listed AWS identifier and names the file", () => {
		for (const pattern of LEAK_PATTERNS) {
			expect(leakProblems({ "ops/deploy/chart/values.yaml": `key: ${pattern}thing\n` })).toEqual([
				`ops/deploy/chart/values.yaml: AWS identifier ${pattern}`,
			]);
		}
	});

	test("ignores the AWS module and honors an explicit allowlist entry", () => {
		const files = {
			"infra/terraform/modules/aws/main.tf": 'resource "aws_instance" "node" {}',
			"backend/app/storage/obstore.py": "endpoint = amazonaws.com",
		};
		expect(leakProblems(files)).toEqual(["backend/app/storage/obstore.py: AWS identifier amazonaws.com"]);
		expect(leakProblems(files, [{ path: "backend/app/storage/obstore.py", pattern: "amazonaws.com" }])).toEqual([]);
	});
});

describe("AWS identifier boundaries", () => {
	test("ignores AWS prefixes inside other identifiers and flags whole prefixes", () => {
		expect(leakProblems({ "backend/app/main.py": "draws_ withdraws_ LAWS_ my_aws_value xboto3" })).toEqual([]);
		for (const [text, pattern] of [
			['resource "aws_s3_bucket" "uploads" {}', "aws_"],
			["AWS_REGION=us-east-1", "AWS_"],
			['const region = process.env["AWS_REGION"];', "AWS_"],
			["import boto3", "boto3"],
		] as const) {
			expect(leakProblems({ "backend/app/main.py": text })).toEqual([`backend/app/main.py: AWS identifier ${pattern}`]);
		}
	});
});

describe("cloudLeaks", () => {
	test("the repository has no AWS identifiers outside the AWS module", () => {
		expect(cloudLeaks(join(import.meta.dir, "../../.."))).toEqual([]);
	});

	test("scans chart, backend, mobile clients, and compose files, and catches a seeded leak", () => {
		const root = mkdtempSync(join(tmpdir(), "leak-"));
		for (const dir of ["ops/deploy/chart", "backend/app", "mobile/src/client", "infra/terraform/modules/aws"])
			mkdirSync(join(root, dir), { recursive: true });
		writeFileSync(join(root, "ops/deploy/chart/values.yaml"), "image: repo/app\n");
		writeFileSync(join(root, "backend/app/main.py"), "x = 1\n");
		writeFileSync(join(root, "mobile/src/client/sdk.gen.ts"), "export {};\n");
		writeFileSync(join(root, "compose.yml"), "services: {}\n");
		writeFileSync(join(root, "infra/terraform/modules/aws/main.tf"), 'resource "aws_instance" "n" {}\n');
		expect(leakScanFiles(root)).toEqual([
			"backend/app/main.py",
			"compose.yml",
			"infra/terraform/modules/aws/main.tf",
			"mobile/src/client/sdk.gen.ts",
			"ops/deploy/chart/values.yaml",
		]);
		expect(cloudLeaks(root)).toEqual([]);
		writeFileSync(join(root, "mobile/src/client/sdk.gen.ts"), 'const host = "s3.amazonaws.com";\n');
		expect(cloudLeaks(root)).toEqual(["mobile/src/client/sdk.gen.ts: AWS identifier amazonaws.com"]);
	});
});

describe("cloudLeaks on Terraform", () => {
	test("skips the AWS module and flags AWS resources in other cloud modules", () => {
		const root = mkdtempSync(join(tmpdir(), "leak-infra-"));
		try {
			for (const cloud of ["aws", "gcp"]) mkdirSync(join(root, "infra/terraform/modules", cloud), { recursive: true });
			mkdirSync(join(root, "infra/terraform/modules/gcp/.terraform"), { recursive: true });
			writeFileSync(join(root, "infra/terraform/modules/gcp/.terraform/cache"), "aws_cached");
			writeFileSync(join(root, "infra/terraform/modules/aws/main.tf"), 'resource "aws_instance" "node" {}');
			expect(cloudLeaks(root)).toEqual([]);
			writeFileSync(join(root, "infra/terraform/modules/gcp/main.tf"), 'resource "aws_instance" "node" {}');
			expect(cloudLeaks(root)).toEqual(["infra/terraform/modules/gcp/main.tf: AWS identifier aws_"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
