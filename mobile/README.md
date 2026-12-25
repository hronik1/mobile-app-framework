# Mobile app

An Expo dev build (llama.rn is a native module, so Expo Go cannot run it). It calls the backend only through the generated client in `src/client/`.

```bash
bun install
EXPO_PUBLIC_API_URL=http://localhost:8000 bun run ios
```

`EXPO_PUBLIC_API_URL` defaults to `http://localhost:8000`. The Android emulator reaches the host at `http://10.0.2.2:8000`, and a physical device needs the host's LAN address.

Regenerate the client from the repository root with `scripts/generate-client.sh`.
