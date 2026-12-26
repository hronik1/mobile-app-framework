export type TodoCase = {
	input: string;
	expected: { title: string; due: string | null };
};
const DAYS: Record<string, string> = {
	monday: "mon",
	mon: "mon",
	tuesday: "tue",
	tues: "tue",
	tue: "tue",
	wednesday: "wed",
	wed: "wed",
	thursday: "thu",
	thurs: "thu",
	thur: "thu",
	thu: "thu",
	friday: "fri",
	fri: "fri",
	saturday: "sat",
	sat: "sat",
	sunday: "sun",
	sun: "sun",
};
const RELATIVE: Record<string, number> = { today: 0, tomorrow: 1 };
const WEEK = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
function parseJson(output: string): unknown {
	const start = output.indexOf("{");
	const end = output.lastIndexOf("}");
	if (start === -1 || end <= start) return undefined;
	try {
		return JSON.parse(output.slice(start, end + 1));
	} catch {
		return undefined;
	}
}
function todoOf(
	output: string,
): { title: string; due: string | null } | undefined {
	const value = parseJson(output);
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return undefined;
	const record = value as Record<string, unknown>;
	if (typeof record.title !== "string") return undefined;
	if (!(record.due === null || typeof record.due === "string"))
		return undefined;
	return { title: record.title, due: record.due };
}
export function normalizeTitle(title: string): string {
	return title
		.toLowerCase()
		.replace(/[^a-z0-9' ]+/g, " ")
		.split(/\s+/)
		.filter((word) => word.length > 0 && !["a", "an", "the"].includes(word))
		.join(" ");
}
export function normalizeDue(due: string | null): string | null | undefined {
	if (due === null) return null;
	const text = due.toLowerCase().trim();
	if (["null", "none", ""].includes(text)) return null;
	let day: string | undefined;
	for (const [name, short] of Object.entries(DAYS)) {
		if (new RegExp(`\\b${name}\\b`).test(text)) {
			day = short;
			break;
		}
	}
	if (day === undefined) {
		for (const [name, offset] of Object.entries(RELATIVE)) {
			if (new RegExp(`\\b${name}\\b`).test(text)) day = WEEK[offset];
		}
	}
	let time: string | undefined;
	const clock = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/.exec(
		text.replace(
			/\b(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)[a-z]*\b/g,
			" ",
		),
	);
	if (/\bnoon\b/.test(text)) time = "12:00";
	else if (/\bmidnight\b/.test(text)) time = "00:00";
	else if (clock) {
		let hour = Number(clock[1]);
		const minute = clock[2] ?? "00";
		const meridiem = clock[3];
		if (meridiem === "pm" && hour < 12) hour += 12;
		if (meridiem === "am" && hour === 12) hour = 0;
		const explicit24Hour = clock[2] !== undefined || clock[1]?.startsWith("0");
		if (!meridiem && !explicit24Hour && hour >= 1 && hour <= 6) hour += 12;
		if (hour > 23 || Number(minute) > 59) return undefined;
		time = `${String(hour).padStart(2, "0")}:${minute}`;
	}
	if (day === undefined && time === undefined) return undefined;
	return [day, time].filter((part) => part !== undefined).join(" ");
}
export const checks: Record<string, (output: string, row: TodoCase) => number> =
	{
		schema: (output) => (todoOf(output) ? 1 : 0),
		title: (output, row) => {
			const todo = todoOf(output);
			return todo &&
				normalizeTitle(todo.title) === normalizeTitle(row.expected.title)
				? 1
				: 0;
		},
		due: (output, row) => {
			const todo = todoOf(output);
			if (!todo) return 0;
			const got = normalizeDue(todo.due);
			const want = normalizeDue(row.expected.due);
			return got !== undefined && got === want ? 1 : 0;
		},
	};
