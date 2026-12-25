import { join } from "node:path"

const dist = join(import.meta.dir, "../dist")

Bun.serve({
  hostname: "localhost",
  port: 5173,
  async fetch(request) {
    const path = join(dist, new URL(request.url).pathname)
    const file = Bun.file(path)
    if (path.startsWith(dist) && (await file.exists())) {
      return new Response(file)
    }
    return new Response(Bun.file(join(dist, "index.html")))
  },
})
