// Points the web client that scripts/generate-client.sh writes at the stack under test.
// The mobile client (PR 11) joins it here, so both clients run the same checks.
import { client } from "../../../frontend/src/client/client.gen";
import { LoginService, UsersService } from "../../../frontend/src/client/sdk.gen";

function required(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set. Run this through ./verify api`);
	return value;
}

client.setConfig({ baseURL: required("API_URL") });

export const superuser = {
	email: required("FIRST_SUPERUSER"),
	password: required("FIRST_SUPERUSER_PASSWORD"),
};

export function auth(token: string) {
	return { headers: { Authorization: `Bearer ${token}` } };
}

export async function logIn(username: string, password: string): Promise<string> {
	const { data } = await LoginService.loginAccessToken({ body: { username, password } });
	return data.access_token;
}

export async function signUp(): Promise<{ email: string; token: string }> {
	const email = `verify-${crypto.randomUUID()}@example.com`;
	const password = crypto.randomUUID();
	await UsersService.registerUser({ body: { email, password, full_name: "Verify User" } });
	return { email, token: await logIn(email, password) };
}
