export type Run = { code: number; out: string };

/** Run a command and capture stdout and stderr together. Never throws on a nonzero exit. */
export async function run(
	cmd: string[],
	opts: { cwd?: string; env?: Record<string, string>; log?: string } = {},
): Promise<Run> {
	try {
		const proc = Bun.spawn(cmd, {
			cwd: opts.cwd,
			env: { ...process.env, ...opts.env },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		const out = stdout + stderr;
		if (opts.log) await appendLog(opts.log, `$ ${cmd.join(" ")}\n${out}\n`);
		return { code, out };
	} catch (error) {
		// Bun.spawn throws when the executable is missing.
		return { code: 127, out: String(error) };
	}
}

async function appendLog(path: string, text: string): Promise<void> {
	const file = Bun.file(path);
	const previous = (await file.exists()) ? await file.text() : "";
	await Bun.write(path, previous + text);
}
