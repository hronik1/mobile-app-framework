# Mobile app

An Expo dev build (llama.rn is a native module, so Expo Go cannot run it). It calls the backend only through the generated client in `src/client/`.

```bash
bun install
EXPO_PUBLIC_API_URL=http://localhost:8000 bun run ios
```

`EXPO_PUBLIC_API_URL` defaults to `http://localhost:8000`. The Android emulator reaches the host at `http://10.0.2.2:8000`, and a physical device needs the host's LAN address.

## Tests

`bun run test` runs the headless tests. From the repository root, `bun ops/verify/mobile-web.ts` starts the compose stack, runs the live API tests, exports the web bundle and drives it with Playwright. It needs Docker, port 5173 (the API's allowed CORS origin) and `bunx playwright install chromium`. The screenshot lands in `verify-out/`. It proves the screens and API calls in a browser, not a native build.

Regenerate the client from the repository root with `scripts/generate-client.sh`.
