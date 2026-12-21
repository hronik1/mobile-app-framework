# Appendix E: Clients and design

## Clients

### Mobile

The mobile app is an Expo dev build in TypeScript with expo-router. It needs a dev build, not Expo Go, because llama.rn is a native module. The app calls the backend only through the generated hey-api client. `scripts/generate-client.sh` already dumps `openapi.json` and runs `@hey-api/openapi-ts` for `frontend/`. It gets extended to emit into `mobile/src/client/` too. A CI check fails if either generated client differs from the committed one.

### Web

The template's React/Vite frontend stays, trimmed to login, sign-up, password reset, user settings, and items. Items stay because `./verify api` and `./verify e2e` use them as the example resource. Trimming removes the upstream branding, the deploy config, and any page the example app does not use. `./verify web` runs its Playwright suite.

It already uses the generated client and has e2e tests. A second client shows the API is not shaped around mobile screens. Support and admin tools do not live in the public web app; a separate VPN-only support/admin panel is planned for v1.2. The cost is two clients and one more verify layer to keep green on every API change. Apps that never ship web answer `keep_web: false` in copier.

## Design bootstrapping

### UI design system

The web client already has a design system. It uses Tailwind v4 through `@tailwindcss/vite` and shadcn (`frontend/components.json`, style `new-york`). Its tokens are CSS variables in `frontend/src/index.css`, with `:root` and `.dark` blocks in `oklch()` colors. Dark mode is a class set by `frontend/src/components/theme-provider.tsx`. `frontend/src/components/ui/` holds 24 components built on Radix, with lucide icons.

React Native does not parse `oklch()`. `@react-native/normalize-colors` accepts hex, `rgb`, `hsl`, and `hwb`. Tokens therefore need one source that builds into two formats.

Decision: a `packages/tokens` package (`@framework/tokens`).

| Piece | Decision |
| --- | --- |
| Source | `packages/tokens/src/tokens.ts`. Semantic colors for light and dark, named like the shadcn variables (`background`, `foreground`, `primary`, `muted`, `destructive`, `border`, `ring`). Spacing scale, radius, and type scale. |
| Web output | `frontend/src/tokens.css` with `:root` and `.dark` variables in `oklch()`. `index.css` imports it in place of its inline blocks. shadcn names stay, so `npx shadcn add` keeps working. |
| Mobile output | `tokens.native.ts` with hex colors, converted at build time |
| Theming | Web keeps `theme-provider.tsx`. Mobile sets `userInterfaceStyle: "automatic"` in `app.json`, reads `useColorScheme()`, and stores a user override. A `ThemeProvider` hands out the tokens for the current scheme. |
| Mobile base components | `mobile/src/ui/`: `Screen`, `Text`, `Button`, `Input`, `Card`, `ListRow`, `EmptyState`, `Toast`, and `StreamingText` for LLM output |

Accessibility baseline:

| Rule | Check |
| --- | --- |
| Text contrast at least 4.5:1 (WCAG AA) for every foreground and background pair, in both themes | Unit test in `packages/tokens` |
| Touch targets at least 44 pt on iOS and 48 dp on Android | Base components enforce a minimum size |
| Text follows the system font size | `allowFontScaling` stays on. Text containers have no fixed height. |
| Every pressable has `accessibilityRole` and `accessibilityLabel` | Lint rule on `mobile/` |
| Web routes have no axe violations | `@axe-core/playwright` in `./verify design` |

`./verify design` checks that generated token files match the source, runs the contrast test, and runs axe on web routes. Visual snapshots are opt-in with `--visual`: Playwright `toHaveScreenshot` on web and Maestro `takeScreenshot` with an image diff on mobile. Fonts and rendering differ across machines, which makes snapshots flaky by default.

Mobile styling options:

| Option | Shares tokens with web | State in November 2026 | Cost |
| --- | --- | --- | --- |
| NativeWind | Same Tailwind class names | Stable 4.2.7 supports Tailwind v3 only. The web client uses v4. Tailwind v4 support is 5.0.0-rc.1, pinned to an exact RC of `react-native-css`. The RC line has had native bugs on CSS-variable colors. Issue #1870, where `bg-primary/80` rendered no color, was closed in November. | A Babel and Metro transform. With 4.x, two Tailwind majors in one repo. |
| Tamagui | No. It has its own token and theme system. | Stable, and targets web too | Its own compiler and component library, which duplicates shadcn on web |
| `StyleSheet` with generated tokens | Same values, not class names | Built into React Native | About 9 base components written by hand. No class-name parity with web. |

Decision: `StyleSheet` with generated tokens. It adds no dependency and works with the current Expo SDK. Revisit NativeWind when 5.x moves to the npm `latest` tag. Tokens stay the source either way, so a later move happens one component at a time.

### Starting a new app

1. Generate the app:

	```
	uvx copier copy --vcs-ref framework-v0.1.0 gh:hronik1/mobile-app-framework my-app
	```

	Copier asks for `project_name`, `project_slug`, `bundle_id`, `domain`, and the feature questions in [Feature selection](f-upgrades-and-feature-selection.md#feature-selection). It writes `.copier-answers.yml`, which `copier update` needs later. The repo is private, so this step needs git access to it.

2. Copier renders the names. These places hold template branding today:

	| File | Today | Rendered from |
	| --- | --- | --- |
	| `.env` | `PROJECT_NAME="Full Stack FastAPI Project"` | `project_name` |
	| `frontend/index.html`, `frontend/src/components/Common/Footer.tsx` | Template name | `project_name` |
	| `package.json` | `"name": "fastapi-full-stack-template"` | `project_slug` |
	| `compose.yml` | `image: backend:latest` | `<project_slug>-backend` |
	| `mobile/app.json` | New in this framework | `name`, `slug`, `ios.bundleIdentifier`, `android.package` |

3. Copier's `_tasks` runs `scripts/init-env`. The template commits `.env` with `changethis` values, and `config.py` raises on them outside development. Apps commit `.env.example` and gitignore `.env`. `init-env` writes `.env` with fresh `SECRET_KEY`, `POSTGRES_PASSWORD`, and `FIRST_SUPERUSER_PASSWORD` values from `secrets.token_urlsafe(32)`. CI generates its own values per run, because its database is thrown away, so CI needs no repo secrets.
4. Install and start: `uv sync`, `bun install`, `docker compose up -d --wait`. The `prestart` service migrates and creates the superuser.
5. Build the mobile dev build: `cd mobile && npx expo run:ios`.
6. Run `./verify all`. A new app is ready when every layer passes. Commit that output with the first commit.
