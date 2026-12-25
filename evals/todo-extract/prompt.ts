export const PROMPT_VERSION = "todo-extract-v2";
export const JSON_SCHEMA = {
	type: "object",
	properties: { title: { type: "string" }, due: { type: ["string", "null"] } },
	required: ["title", "due"],
};
export function buildPrompt(input: string): string {
	const system = [
		"Turn the user's sentence into one todo. Reply with JSON only, no other text.",
		'The JSON has exactly two keys: "title" and "due".',
		'"title" is the task itself, lowercase, without lead-ins like "remind me to", "please", "todo:", or "can you add", and without the day or time.',
		'"due" is the weekday as mon, tue, wed, thu, fri, sat, or sun, followed by a 24-hour time like "fri 17:00" only when the sentence gives a time.',
		'If the sentence gives a day but no time, "due" is only the weekday, like "fri". If it gives no day, "due" is null. Never invent a day or a time.',
		"Today is Monday, so tomorrow is tue.",
		"Examples:",
		'"remind me to call mom" -> {"title": "call mom", "due": null}',
		'"email Sam on thursday" -> {"title": "email sam", "due": "thu"}',
		'"buy milk tomorrow at 6pm" -> {"title": "buy milk", "due": "tue 18:00"}',
	].join("\n");
	return `<|im_start|>system\n${system}<|im_end|>\n<|im_start|>user\n${input}<|im_end|>\n<|im_start|>assistant\n`;
}
