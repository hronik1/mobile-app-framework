export type JunitCounts = { total: number; passed: number; skipped: number; failures: string[] };

function attr(tag: string, name: string): string | undefined {
	return new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
}

function unescapeXml(text: string): string {
	return text
		.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
		.replaceAll("&quot;", '"')
		.replaceAll("&apos;", "'")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&amp;", "&");
}

export function parseJunit(xml: string): JunitCounts {
	const failures: string[] = [];
	let total = 0;
	let skipped = 0;
	const cases = xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g);
	for (const [, open = "", , body = ""] of cases) {
		total += 1;
		const classname = attr(open, "classname");
		const name = unescapeXml(`${classname ? `${classname}.` : ""}${attr(open, "name") ?? "?"}`);
		const failure = /<(failure|error)\b([^>]*)>?/.exec(body);
		if (failure) {
			const attributes = failure[2];
			let message = attributes === undefined ? undefined : attr(attributes, "message");
			if (message === undefined) message = failure[1];
			if (message === undefined) message = "failed";
			message = unescapeXml(message);
			failures.push(`${name}: ${message.split("\n")[0]}`);
		} else if (/<skipped\b/.test(body)) {
			skipped += 1;
		}
	}
	return { total, passed: total - failures.length - skipped, skipped, failures };
}
