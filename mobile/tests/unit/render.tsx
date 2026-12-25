import { act, type ReactElement } from "react"
import { createRoot, type Root } from "test-renderer"

import { ThemeProvider } from "../../src/ui/ThemeProvider"

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

export async function render(element: ReactElement): Promise<Root> {
  const root = createRoot({ textComponentTypes: ["Text"] })
  await act(async () => {
    root.render(<ThemeProvider>{element}</ThemeProvider>)
  })
  return root
}

export function host(root: Root, type: string) {
  const [match] = root.container.queryAll((node) => node.type === type)
  if (!match) throw new Error(`no ${type} rendered`)
  return match.props
}

export function style(props: { style?: unknown }): Record<string, unknown> {
  return Object.assign({}, ...[props.style].flat(Number.POSITIVE_INFINITY))
}
