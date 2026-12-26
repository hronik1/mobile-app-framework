import { writeFileSync } from "node:fs"

import { expect, test } from "@playwright/test"

import { required } from "../tests/env"

const email = required("FIRST_SUPERUSER")
const password = required("FIRST_SUPERUSER_PASSWORD")
const TRACEPARENT = /^00-([0-9a-f]{32})-[0-9a-f]{16}-01$/

test("creates an item and records its title and trace id", async ({ page }) => {
  const title = `e2e item ${Date.now()}`
  await page.goto("/")
  await page.getByTestId("email-input").fill(email)
  await page.getByTestId("password-input").fill(password)
  await page.getByTestId("login-button").click()
  await expect(page.getByTestId("user-email")).toHaveText(email)

  await page.getByTestId("item-title-input").fill(title)
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/v1/items/",
  )
  await page.getByTestId("item-create-button").click()
  const response = await created
  expect(response.status()).toBe(200)
  const item = (await response.json()) as { id: string; title: string }
  await expect(page.getByTestId("items-list")).toContainText(title)

  const traceparent = response.request().headers().traceparent ?? ""
  const traceId = TRACEPARENT.exec(traceparent)?.[1] ?? ""
  expect(traceId).not.toBe("")
  await expect(page.getByTestId("last-trace-id")).toHaveText(traceId)

  await page.getByTestId("assistant-prompt").fill("hello")
  await page.getByTestId("assistant-generate").click()
  await expect(page.getByTestId("assistant-output")).toHaveText(
    "Hello! I am the on-device assistant.",
  )

  const resultPath = process.env.E2E_RESULT_PATH
  if (resultPath) {
    writeFileSync(
      resultPath,
      `${JSON.stringify({ title, itemId: item.id, traceId })}\n`,
    )
  }
})
