import { describe, expect, test } from "bun:test";
import { LoginService, UsersService } from "../../../frontend/src/client/sdk.gen";
import { auth, logIn, signUp, superuser } from "./client";

describe("users", () => {
	test("sign up, then log in, then read me", async () => {
		const { email, token } = await signUp();
		const { data: me } = await UsersService.readUserMe(auth(token));
		expect(me.email).toBe(email);
		expect(me.is_superuser).toBe(false);
	});

	test("the superuser can list users", async () => {
		const token = await logIn(superuser.email, superuser.password);
		const { data } = await UsersService.readUsers(auth(token));
		expect(data.count).toBeGreaterThanOrEqual(1);
	});

	test("a wrong password returns 400 with a detail message", async () => {
		const result = await LoginService.loginAccessToken({
			body: { username: superuser.email, password: "wrong-password" },
			throwOnError: false,
		});
		expect(result.status).toBe(400);
		// The OpenAPI schema does not declare this 400, so its generated type is wrong.
		const body: unknown = result.error;
		expect(body).toEqual({ detail: "Incorrect email or password" });
	});

	test("a request without a token returns 401", async () => {
		const result = await UsersService.readUserMe({ throwOnError: false });
		expect(result.status).toBe(401);
	});

	test("a normal user cannot list users", async () => {
		const { token } = await signUp();
		const result = await UsersService.readUsers({ ...auth(token), throwOnError: false });
		expect(result.status).toBe(403);
	});
});
