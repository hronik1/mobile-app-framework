export type Oklch = readonly [l: number, c: number, h: number, alpha?: number];

export function toLinearSrgb([l, c, h]: Oklch): [number, number, number] {
	const radians = (h * Math.PI) / 180;
	const a = c * Math.cos(radians);
	const b = c * Math.sin(radians);
	const long = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const medium = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const short = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
	return [
		4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
		-1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
		-0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short,
	];
}

function encode(linear: number): number {
	const clamped = Math.min(1, Math.max(0, linear));
	const gamma = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
	return Math.round(gamma * 255);
}

function pair(byte: number): string {
	return byte.toString(16).padStart(2, "0");
}

export function toHex(color: Oklch): string {
	const rgb = toLinearSrgb(color).map((channel) => pair(encode(channel)));
	const alpha = color[3] === undefined ? "" : pair(Math.round(color[3] * 255));
	return `#${rgb.join("")}${alpha}`;
}

function decode(byte: number): number {
	const value = byte / 255;
	return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(hex: string): number {
	const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
	if (!match) throw new Error(`expected an opaque #rrggbb color, got ${hex}`);
	const [r, g, b] = [match[1], match[2], match[3]].map((part) => decode(Number.parseInt(part ?? "", 16)));
	return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

export function contrastRatio(first: string, second: string): number {
	const [light, dark] = [relativeLuminance(first), relativeLuminance(second)].sort((x, y) => y - x);
	return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
}
