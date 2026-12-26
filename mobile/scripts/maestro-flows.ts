import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

export const APP_ID = "com.example.app"

const SOURCE_DIRS = ["app", "src"]
const TEST_ID = /testID=(?:"([^"]+)"|\{\s*"([^"]+)"\s*\})/g

export function declaredTestIds(mobile: string): Set<string> {
  const ids = new Set<string>()
  for (const dir of SOURCE_DIRS) {
    for (const file of readdirSync(join(mobile, dir), { recursive: true })) {
      const path = join(mobile, dir, String(file))
      if (!/\.tsx?$/.test(path) || path.includes("/client/")) continue
      for (const match of readFileSync(path, "utf8").matchAll(TEST_ID)) {
        const id = match[1] ?? match[2]
        if (id) ids.add(id)
      }
    }
  }
  return ids
}

function selectors(node: unknown, found: string[]): void {
  if (Array.isArray(node)) {
    for (const child of node) selectors(child, found)
    return
  }
  if (typeof node !== "object" || node === null) return
  for (const [key, value] of Object.entries(node)) {
    if (key === "id" && typeof value === "string") found.push(value)
    else selectors(value, found)
  }
}

export function flowProblems(
  name: string,
  text: string,
  testIds: Set<string>,
): string[] {
  const documents = text.split(/^---\s*$/m)
  if (documents.length !== 2) {
    return [`${name}: expected a header and a command list separated by ---`]
  }
  let header: unknown
  let commands: unknown
  try {
    header = Bun.YAML.parse(documents[0] ?? "")
    commands = Bun.YAML.parse(documents[1] ?? "")
  } catch (error) {
    return [
      `${name}: invalid YAML: ${error instanceof Error ? error.message : String(error)}`,
    ]
  }
  const problems: string[] = []
  const appId =
    typeof header === "object" && header !== null && "appId" in header
      ? header.appId
      : undefined
  if (appId !== APP_ID)
    problems.push(
      `${name}: appId must be ${APP_ID}, got ${JSON.stringify(appId)}`,
    )
  if (!Array.isArray(commands) || commands.length === 0) {
    problems.push(`${name}: the command list is empty`)
    return problems
  }
  const ids: string[] = []
  selectors(commands, ids)
  for (const id of ids) {
    if (id.includes("${")) continue
    if (!testIds.has(id))
      problems.push(
        `${name}: id ${id} is not a testID in mobile/app or mobile/src`,
      )
  }
  return problems
}

const FLOW_VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g
const PROVIDED_VARIABLES = ["EMAIL", "PASSWORD", "ITEM_TITLE"]

export function checkMaestroFlows(mobile: string): {
  files: string[]
  flows: number
  problems: string[]
} {
  const dir = join(mobile, ".maestro")
  const files = readdirSync(dir)
    .filter((file) => /\.ya?ml$/.test(file))
    .sort()
  const testIds = declaredTestIds(mobile)
  const problems = files.flatMap((file) =>
    flowProblems(file, readFileSync(join(dir, file), "utf8"), testIds),
  )
  if (files.length === 0) problems.push("mobile/.maestro has no flows")
  for (const file of files) {
    const text = readFileSync(join(dir, file), "utf8")
    const names = new Set(
      [...text.matchAll(FLOW_VARIABLE)].map((m) => m[1] ?? ""),
    )
    for (const name of [...names].sort()) {
      if (!PROVIDED_VARIABLES.includes(name)) {
        problems.push(
          `${file}: variable ${name} is not passed by ./verify mobile (passes ${PROVIDED_VARIABLES.join(", ")})`,
        )
      }
    }
  }
  return { files, flows: files.length, problems }
}

if (import.meta.main) {
  const { flows, problems } = checkMaestroFlows(join(import.meta.dir, ".."))
  for (const problem of problems) console.error(problem)
  console.log(`maestro flows: ${flows} checked, ${problems.length} problems`)
  process.exit(problems.length === 0 ? 0 : 1)
}
