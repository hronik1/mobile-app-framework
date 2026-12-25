import { expect, type Page, test } from "@playwright/test"

import { required } from "../tests/env"

const email = required("FIRST_SUPERUSER")
const password = required("FIRST_SUPERUSER_PASSWORD")

async function signIn(page: Page, secret: string) {
  await page.getByTestId("email-input").fill(email)
  await page.getByTestId("password-input").fill(secret)
  await page.getByTestId("login-button").click()
}

test("signs in, shows live meta, survives a reload and signs out", async ({
  page,
}) => {
  await page.goto("/")
  const button = await page.getByTestId("login-button").boundingBox()
  expect(button?.height).toBeGreaterThanOrEqual(44)
  await signIn(page, `${password}-wrong`)
  await expect(page.getByTestId("login-error")).toHaveText(
    "Incorrect email or password",
  )

  const meta = page.waitForRequest((request) =>
    Boolean(
      request.url().endsWith("/api/v1/meta") && request.headers().authorization,
    ),
  )
  await signIn(page, password)
  expect((await meta).headers()["x-app-version"]).toBe("1.0.0")
  await expect(page.getByTestId("user-email")).toHaveText(email)
  await expect(page.getByTestId("flag-welcome_banner")).toHaveText(
    'welcome_banner: "Welcome back"',
  )
  await page.screenshot({ path: required("SCREENSHOT_PATH") })

  await page.getByTestId("assistant-prompt").fill("hello")
  await page.getByTestId("assistant-generate").click()
  await expect(page.getByTestId("assistant-output")).toHaveText(
    "Hello! I am the on-device assistant.",
  )

  const appearance = page.getByTestId("appearance-row")
  await appearance.click()
  await appearance.click()
  await expect(appearance).toHaveText("Appearancedark")
  await expect(page.getByTestId("meta")).toHaveCSS(
    "background-color",
    "rgb(23, 23, 23)",
  )

  await page.reload()
  await expect(page.getByTestId("user-email")).toHaveText(email)
  await expect(appearance).toHaveText("Appearancedark")
  await page.getByTestId("sign-out-button").click()
  await expect(page.getByTestId("login-button")).toBeVisible()
  await page.reload()
  await expect(page.getByTestId("login-button")).toBeVisible()
})

test("an outdated app lands on the upgrade screen", async ({ page }) => {
  await page.route("**/api/v1/**", (route) =>
    route.continue({
      headers: { ...route.request().headers(), "x-app-version": "0.9.0" },
    }),
  )
  await page.goto("/")
  await signIn(page, password)
  await expect(page.getByTestId("upgrade-screen")).toBeVisible()
  await expect(page.getByTestId("minimum-version")).toHaveText(
    "Minimum version: 1.0.0",
  )
})
