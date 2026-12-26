import { resolve } from "node:path";
import type * as generated from "../../../frontend/src/client/sdk.gen";

type Result = { status?: number; response?: { status: number } };

type Service = Record<string, (...args: never[]) => Promise<Result>>;

type Loaded = {
	client: { setConfig: (config: Record<string, string>) => unknown };
	sdk: Record<string, unknown>;
	baseUrlKey: "baseURL" | "baseUrl";
};

function required(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set. Run this through ./verify api`);
	return value;
}

async function load(): Promise<Loaded> {
	const snapshot = process.env.API_CLIENT_DIR;
	if (snapshot === undefined) {
		const generated = await import("../../../frontend/src/client/client.gen");
		const sdk = await import("../../../frontend/src/client/sdk.gen");
		return { client: generated.client, sdk, baseUrlKey: "baseURL" };
	}
	const dir = resolve(snapshot);
	const generated = await import(`${dir}/client.gen.ts`);
	const sdk = await import(`${dir}/sdk.gen.ts`);
	return { client: generated.client, sdk, baseUrlKey: "baseUrl" };
}

const loaded = await load();

function withStatus(service: Service): Service {
	return new Proxy(service, {
		get(target, name) {
			const method = Reflect.get(target, name);
			if (typeof method !== "function") return method;
			return async (...args: never[]) => {
				const result: Result = await method.apply(target, args);
				if (result.status === undefined && result.response !== undefined) result.status = result.response.status;
				return result;
			};
		},
	});
}

function service(name: string): Service {
	const found = loaded.sdk[name];
	if (found === undefined) throw new Error(`the API client has no ${name}`);
	return withStatus(found as Service);
}

loaded.client.setConfig({ [loaded.baseUrlKey]: required("API_URL") });

export const ItemsService = service("ItemsService") as unknown as typeof generated.ItemsService;
export const LoginService = service("LoginService") as unknown as typeof generated.LoginService;
export const MetaService = service("MetaService") as unknown as typeof generated.MetaService;
export const UsersService = service("UsersService") as unknown as typeof generated.UsersService;

export const superuser = {
	email: required("FIRST_SUPERUSER"),
	password: required("FIRST_SUPERUSER_PASSWORD"),
};

export function auth(token: string) {
	return { headers: { Authorization: `Bearer ${token}` } };
}

type Login = (options: { body: { username: string; password: string } }) => Promise<{ data: { access_token: string } }>;
type Register = (options: { body: { email: string; password: string; full_name: string } }) => Promise<unknown>;

export async function logIn(username: string, password: string): Promise<string> {
	const login = LoginService.loginAccessToken as unknown as Login;
	const { data } = await login({ body: { username, password } });
	return data.access_token;
}

export async function signUp(): Promise<{ email: string; token: string }> {
	const email = `verify-${crypto.randomUUID()}@example.com`;
	const password = crypto.randomUUID();
	const register = UsersService.registerUser as unknown as Register;
	await register({ body: { email, password, full_name: "Verify User" } });
	return { email, token: await logIn(email, password) };
}
