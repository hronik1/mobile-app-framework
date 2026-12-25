export const PROMPT_VERSION = "todo-extract-v1";
export const JSON_SCHEMA = {
	type: "object",
	properties: { title: { type: "string" }, due: { type: ["string", "null"] } },
	required: ["title", "due"],
};
export function buildPrompt(input: string): string {
	return [
		"<|im_start|>system",
		"Turn the user's sentence into one todo. Reply with JSON only, no other text.",
		'The JSON has exactly two keys: "title" (the task, lowercase, without words like "remind me to") and "due" (a weekday and 24-hour time like "fri 17:00", or null when no day or time is given).',
		"Weekdays are mon, tue, wed, thu, fri, sat, sun. Today is Monday.<|im_end|>",
		"<|im_start|>user",
		input + "<|im_end|>",
		"<|im_start|>assistant",
		"",
	].join("\n");
}
