import { Text } from "./Text"

type Props = {
  text: string
  streaming: boolean
  testID?: string
}

export function StreamingText({ text, streaming, testID }: Props) {
  return (
    <Text
      accessibilityLabel={text}
      accessibilityLiveRegion="polite"
      accessibilityState={{ busy: streaming }}
      testID={testID}
    >
      {text}
      {streaming ? "▍" : null}
    </Text>
  )
}
