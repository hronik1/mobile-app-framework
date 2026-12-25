// The values come from ops/deploy/flags/flags.json through flagd. The code
// default for welcome_banner is different, so a fallback fails these checks.
import { describe, expect, test } from "bun:test";
import { MetaService, UsersService } from "../../../frontend/src/client/sdk.gen";
import { auth, signUp } from "./client";

// compose.yml in this directory's parent sets the minimum to 1.0.0.
function appVersion(version: string) {
	return { headers: { "X-App-Version": version }, throwOnError: false } as const;
}

describe("meta", () => {
	test("an anonymous caller gets the public flags that flagd serves", async () => {
		const { data } = await MetaService.readMeta();
		expect(data).toEqual({
			api_version: "v1",
			min_supported_app_version: "1.0.0",
			flags: { welcome_banner: "Welcome from flagd" },
		});
	});

	test("flagd targets a signed-in caller", async () => {
		const { token } = await signUp();
		const { data } = await MetaService.readMeta(auth(token));
		expect(data.flags).toEqual({ welcome_banner: "Welcome back" });
	});

	test("an old app gets 426 and can still read the minimum version", async () => {
		const refused = await UsersService.readUserMe(appVersion("0.9.0"));
		expect(refused.status).toBe(426);
		const body: unknown = refused.error;
		expect(body).toMatchObject({ min_supported_app_version: "1.0.0" });

		expect((await MetaService.readMeta(appVersion("0.9.0"))).status).toBe(200);
		// 401: the request reached the route, which wants a token.
		expect((await UsersService.readUserMe(appVersion("1.0.0"))).status).toBe(401);
	});
});
