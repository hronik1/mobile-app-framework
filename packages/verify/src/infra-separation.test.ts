import { describe, expect, test } from "bun:test";
import { classifyChange, parseChangedFiles, separationProblems } from "./infra-separation";

describe("classifyChange", () => {
	test("classifies infra, app, and everything else", () => {
		expect(classifyChange("infra/terraform/envs/prod/main.tf")).toBe("infra");
		expect(classifyChange("backend/app/main.py")).toBe("app");
		expect(classifyChange("mobile/src/app.tsx")).toBe("app");
		expect(classifyChange("frontend/src/main.tsx")).toBe("app");
		expect(classifyChange("web/index.ts")).toBe("app");
		expect(classifyChange("ops/deploy/values/prod.yaml")).toBe("other");
		expect(classifyChange("packages/deploy/src/cli.ts")).toBe("other");
		expect(classifyChange("packages/verify/src/deploy.ts")).toBe("other");
		expect(classifyChange("docs/rfcs/0001/g-deployment-and-scaling.md")).toBe("other");
		expect(classifyChange("infrastructure/readme.md")).toBe("other");
	});
});

describe("separationProblems", () => {
	test("passes infra-only, app-only, and deploy-tooling changes", () => {
		expect(separationProblems(["infra/terraform/modules/aws/main.tf", "docs/x.md"])).toEqual([]);
		expect(separationProblems(["backend/app/main.py", "mobile/app.json"])).toEqual([]);
		expect(
			separationProblems(["infra/terraform/modules/aws/main.tf", "ops/deploy/chart/Chart.yaml", "packages/deploy/src/cli.ts"]),
		).toEqual([]);
		expect(separationProblems([])).toEqual([]);
	});

	test("fails a PR that touches both infra and app code, naming the files", () => {
		expect(separationProblems(["infra/terraform/envs/prod/main.tf", "backend/app/api.py", "frontend/src/a.ts"])).toEqual([
			"PR touches both infra/ and app code; split it into an infra PR and an app PR",
			"infra: infra/terraform/envs/prod/main.tf",
			"app: backend/app/api.py",
			"app: frontend/src/a.ts",
		]);
	});
});

describe("parseChangedFiles", () => {
	test("drops blank lines", () => {
		expect(parseChangedFiles("infra/a.tf\n\nbackend/b.py\n")).toEqual(["infra/a.tf", "backend/b.py"]);
	});
});
