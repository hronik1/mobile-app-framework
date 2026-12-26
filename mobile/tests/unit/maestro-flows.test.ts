import { describe, expect, test } from "bun:test"
import { join } from "node:path"

import { checkMaestroFlows, flowProblems } from "../../scripts/maestro-flows"

const mobile = join(import.meta.dir, "../..")
const ids = new Set(["login-button", "user-email"])

function flow(commands: string, appId = "com.example.app"): string {
  return `appId: ${appId}\n---\n${commands}\n`
}

describe("maestro flow validation", () => {
  test("the committed flows are valid and only select declared testIDs", () => {
    expect(checkMaestroFlows(mobile)).toEqual({
      files: [
        "assistant-fake-llm.yaml",
        "login-and-items.yaml",
        "upgrade-426.yaml",
      ],
      flows: 3,
      problems: [],
    })
  })

  test("accepts a flow whose ids exist", () => {
    const text = flow(
      "- tapOn:\n    id: login-button\n- assertVisible:\n    id: user-email",
    )
    expect(flowProblems("ok.yaml", text, ids)).toEqual([])
  })

  test("rejects an id that no testID declares", () => {
    const problems = flowProblems(
      "bad.yaml",
      flow("- tapOn:\n    id: missing"),
      ids,
    )
    expect(problems).toEqual([
      "bad.yaml: id missing is not a testID in mobile/app or mobile/src",
    ])
  })

  test("rejects another appId, an empty command list, and broken YAML", () => {
    expect(
      flowProblems("app.yaml", flow("- launchApp", "other.app"), ids),
    ).toEqual(['app.yaml: appId must be com.example.app, got "other.app"'])
    expect(flowProblems("empty.yaml", flow(""), ids)).toEqual([
      "empty.yaml: the command list is empty",
    ])
    expect(
      flowProblems("broken.yaml", "appId: [\n---\n- launchApp", ids)[0],
    ).toStartWith("broken.yaml: invalid YAML")
  })
})
