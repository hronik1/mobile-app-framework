import type { Run } from "./proc";
import { run } from "./proc";

export const EXPECTED_WORKERS = 2;

export type WorkerState = { id: string; running: boolean; restarts: number; startedAt: string };

/** Parse `docker inspect --format '{{.Id}} {{.State.Running}} {{.RestartCount}} {{.State.StartedAt}}'` output, one line per container. */
export function parseWorkerInspect(output: string): WorkerState[] {
	const workers: WorkerState[] = [];
	for (const line of output.split("\n")) {
		const [id, running, restarts, startedAt] = line.trim().split(/\s+/);
		if (!id || running === undefined || restarts === undefined || startedAt === undefined) continue;
		workers.push({ id, running: running === "true", restarts: Number(restarts), startedAt });
	}
	return workers;
}

function short(id: string): string {
	return id.slice(0, 12);
}

function problems(workers: WorkerState[], when: string): string[] {
	const found: string[] = [];
	if (workers.length !== EXPECTED_WORKERS) {
		found.push(`compose worker ${when}: expected ${EXPECTED_WORKERS} containers, found ${workers.length}`);
	}
	for (const worker of workers) {
		if (!worker.running) found.push(`compose worker ${short(worker.id)} ${when}: not running`);
		if (worker.restarts !== 0) found.push(`compose worker ${short(worker.id)} ${when}: RestartCount ${worker.restarts}, expected 0`);
	}
	return found;
}

/** Check the worker replicas before pytest: 2 containers, each running and never restarted. */
export function checkWorkersBefore(workers: WorkerState[]): string[] {
	return problems(workers, "before pytest");
}

/** Check that the same worker replicas ran through pytest without stopping, restarting, or being replaced. */
export function checkWorkersAfter(before: WorkerState[], after: WorkerState[]): string[] {
	const found = problems(after, "after pytest");
	const afterById = new Map(after.map((worker) => [worker.id, worker]));
	for (const start of before) {
		const end = afterById.get(start.id);
		if (!end) {
			found.push(`compose worker ${short(start.id)}: gone or replaced during pytest`);
		} else if (end.startedAt !== start.startedAt) {
			found.push(`compose worker ${short(start.id)}: StartedAt changed from ${start.startedAt} to ${end.startedAt}`);
		}
	}
	for (const end of after) {
		if (!before.some((start) => start.id === end.id)) {
			found.push(`compose worker ${short(end.id)}: new container appeared during pytest`);
		}
	}
	return found;
}

/** List the stack's worker containers, including stopped ones, and inspect their state. */
export async function inspectWorkers(compose: (args: string[]) => Promise<Run>): Promise<WorkerState[]> {
	const listed = await compose(["ps", "-a", "--quiet", "worker"]);
	const ids = listed.out
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => /^[0-9a-f]{12,64}$/.test(line));
	if (ids.length === 0) return [];
	const inspected = await run([
		"docker",
		"inspect",
		"--format",
		"{{.Id}} {{.State.Running}} {{.RestartCount}} {{.State.StartedAt}}",
		...ids,
	]);
	return parseWorkerInspect(inspected.out);
}
