import AxeBuilder from "@axe-core/playwright"
import { expect, type Page, test } from "@playwright/test"
import { randomItemDescription, randomItemTitle } from "./utils/random"

const WCAG_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]

async function expectNoViolations(page: Page) {
  await page.waitForFunction(() =>
    document.getAnimations().every((animation) => {
      const end = animation.effect?.getComputedTiming().endTime
      return (
        animation.playState !== "running" || end === Number.POSITIVE_INFINITY
      )
    }),
  )
  const { violations } = await new AxeBuilder({ page })
    .withTags(WCAG_AA)
    .analyze()
  const summary = violations.flatMap(({ id, nodes }) =>
    nodes.map(
      (node) => `${id}: ${node.target.join(" ")} ${node.failureSummary}`,
    ),
  )
  expect(summary).toEqual([])
}

async function visit(page: Page, path: string, heading: string | RegExp) {
  await page.goto(path)
  await expect(page.getByRole("heading", { name: heading })).toBeVisible()
  await expectNoViolations(page)
}

for (const scheme of ["light", "dark"] as const) {
  test.describe(`${scheme} theme @a11y`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript(
        (theme) => localStorage.setItem("vite-ui-theme", theme),
        scheme,
      )
    })

    test.describe("signed out", () => {
      test.use({ storageState: { cookies: [], origins: [] } })

      test("public pages have no axe violations", async ({ page }) => {
        await visit(page, "/login", "Login to your account")
        await expect(page.locator("html")).toHaveClass(scheme)
        await visit(page, "/signup", "Create an account")
        await visit(page, "/recover-password", "Password Recovery")
        await visit(page, "/reset-password?token=invalid", "Reset Password")
      })

      test("form errors have no axe violations", async ({ page }) => {
        await page.goto("/signup")
        await page.getByRole("button", { name: "Sign Up" }).click()
        await expect(page.getByText("Full Name is required")).toBeVisible()
        await expectNoViolations(page)
      })
    })

    test("signed in pages have no axe violations", async ({ page }) => {
      await visit(page, "/", /Hi, /)
      await visit(page, "/items", "Items")
      await page.getByRole("button", { name: "Add Item" }).click()
      await expect(page.getByRole("dialog")).toBeVisible()
      await expectNoViolations(page)
      const title = randomItemTitle()
      await page.getByLabel("Title").fill(title)
      await page.getByLabel("Description").fill(randomItemDescription())
      await page.getByRole("button", { name: "Save" }).click()
      await expect(page.getByRole("cell", { name: title })).toBeVisible()
      await expect(page.getByRole("dialog")).toBeHidden()
      await expectNoViolations(page)

      await visit(page, "/admin", "Users")
      await visit(page, "/settings", "User Settings")
      for (const tab of ["Password", "Danger zone"]) {
        await page.getByRole("tab", { name: tab }).click()
        await expectNoViolations(page)
      }
      await page.getByRole("button", { name: "Delete Account" }).click()
      await expect(page.getByRole("dialog")).toBeVisible()
      await expectNoViolations(page)
    })
  })
}
