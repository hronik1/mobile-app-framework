import type { Oklch } from "./color";

const light = {
	background: [1, 0, 0],
	foreground: [0.145, 0, 0],
	card: [1, 0, 0],
	"card-foreground": [0.145, 0, 0],
	popover: [1, 0, 0],
	"popover-foreground": [0.145, 0, 0],
	primary: [0.52, 0.092, 182.4689],
	"primary-foreground": [0.985, 0, 0],
	secondary: [0.97, 0, 0],
	"secondary-foreground": [0.205, 0, 0],
	muted: [0.97, 0, 0],
	"muted-foreground": [0.52, 0, 0],
	accent: [0.97, 0, 0],
	"accent-foreground": [0.205, 0, 0],
	destructive: [0.55, 0.222, 27.325],
	"destructive-foreground": [0.985, 0, 0],
	border: [0.922, 0, 0],
	input: [0.922, 0, 0],
	ring: [0.708, 0, 0],
	"chart-1": [0.646, 0.222, 41.116],
	"chart-2": [0.6, 0.118, 184.704],
	"chart-3": [0.398, 0.07, 227.392],
	"chart-4": [0.828, 0.189, 84.429],
	"chart-5": [0.769, 0.188, 70.08],
	sidebar: [0.985, 0, 0],
	"sidebar-foreground": [0.145, 0, 0],
	"sidebar-primary": [0.52, 0.092, 182.4689],
	"sidebar-primary-foreground": [0.985, 0, 0],
	"sidebar-accent": [0.97, 0, 0],
	"sidebar-accent-foreground": [0.205, 0, 0],
	"sidebar-border": [0.922, 0, 0],
	"sidebar-ring": [0.708, 0, 0],
} satisfies Record<string, Oklch>;

export type ColorName = keyof typeof light;

const dark: Record<ColorName, Oklch> = {
	background: [0.145, 0, 0],
	foreground: [0.985, 0, 0],
	card: [0.205, 0, 0],
	"card-foreground": [0.985, 0, 0],
	popover: [0.205, 0, 0],
	"popover-foreground": [0.985, 0, 0],
	primary: [0.704, 0.12, 182.4689],
	"primary-foreground": [0.205, 0, 0],
	secondary: [0.269, 0, 0],
	"secondary-foreground": [0.985, 0, 0],
	muted: [0.269, 0, 0],
	"muted-foreground": [0.708, 0, 0],
	accent: [0.269, 0, 0],
	"accent-foreground": [0.985, 0, 0],
	destructive: [0.704, 0.183, 22.216],
	"destructive-foreground": [0.205, 0, 0],
	border: [1, 0, 0, 0.1],
	input: [1, 0, 0, 0.15],
	ring: [0.556, 0, 0],
	"chart-1": [0.488, 0.243, 264.376],
	"chart-2": [0.696, 0.17, 162.48],
	"chart-3": [0.769, 0.188, 70.08],
	"chart-4": [0.627, 0.265, 303.9],
	"chart-5": [0.645, 0.246, 16.439],
	sidebar: [0.205, 0, 0],
	"sidebar-foreground": [0.985, 0, 0],
	"sidebar-primary": [0.704, 0.12, 182.4689],
	"sidebar-primary-foreground": [0.205, 0, 0],
	"sidebar-accent": [0.269, 0, 0],
	"sidebar-accent-foreground": [0.985, 0, 0],
	"sidebar-border": [1, 0, 0, 0.1],
	"sidebar-ring": [0.556, 0, 0],
};

export const colors = { light, dark } satisfies Record<string, Record<ColorName, Oklch>>;

export type Scheme = keyof typeof colors;

export const spacing = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;

export const radius = { sm: 6, md: 8, lg: 10, xl: 14 } as const;

export const typeScale = {
	caption: { fontSize: 14, lineHeight: 20, fontWeight: "400" },
	body: { fontSize: 16, lineHeight: 24, fontWeight: "400" },
	label: { fontSize: 16, lineHeight: 24, fontWeight: "600" },
	title: { fontSize: 24, lineHeight: 32, fontWeight: "600" },
} as const;

const textOnSurface: readonly [ColorName, ColorName][] = [
	["primary", "background"],
	["primary", "card"],
	["destructive", "background"],
	["destructive", "card"],
	["muted-foreground", "background"],
	["muted-foreground", "card"],
];

function isColorName(name: string): name is ColorName {
	return Object.hasOwn(light, name);
}

function foregroundPairs(): [ColorName, ColorName][] {
	return Object.keys(light)
		.filter(isColorName)
		.filter((name) => name.endsWith("foreground"))
		.map((name) => {
			const surface = name === "foreground" ? "background" : name.replace(/-foreground$/, "");
			if (!isColorName(surface)) throw new Error(`${name} has no surface color ${surface}`);
			return [name, surface];
		});
}

export const textPairs: readonly [ColorName, ColorName][] = [...foregroundPairs(), ...textOnSurface];
