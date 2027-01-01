import { LLMError } from "@framework/llm/types"
import { useEffect, useRef, useState } from "react"
import { View } from "react-native"
import { useLLM } from "../llm/provider"
import { Button, Card, Input, StreamingText, Text, useTheme } from "../ui"

export function AssistantCard() {
  const llm = useLLM()
  const { spacing } = useTheme()
  const [prompt, setPrompt] = useState("")
  const [text, setText] = useState("")
  const [streaming, setStreaming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const active = useRef<AbortController | null>(null)

  useEffect(() => {
    return () => {
      const controller = active.current
      active.current = null
      controller?.abort()
    }
  }, [])

  async function generate() {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    setText("")
    setError(null)
    setStreaming(true)
    try {
      for await (const token of llm.generate(prompt, {
        signal: controller.signal,
      })) {
        if (active.current !== controller) return
        setText((current) => current + token.text)
      }
    } catch (caught) {
      if (active.current !== controller) return
      if (!(caught instanceof LLMError && caught.code === "ABORTED")) {
        setError(
          caught instanceof LLMError ? caught.message : "Generation failed",
        )
      }
    } finally {
      if (active.current === controller) {
        active.current = null
        setStreaming(false)
      }
    }
  }

  return (
    <Card testID="assistant">
      <Text variant="label">On-device assistant</Text>
      <Input
        label="Prompt"
        onChangeText={setPrompt}
        testID="assistant-prompt"
        value={prompt}
      />
      <View style={{ flexDirection: "row", gap: spacing.sm }}>
        <Button
          disabled={streaming || prompt.trim().length === 0}
          onPress={generate}
          testID="assistant-generate"
          title="Generate"
        />
        {streaming ? (
          <Button
            onPress={() => active.current?.abort()}
            testID="assistant-stop"
            title="Stop"
            variant="secondary"
          />
        ) : null}
      </View>
      <StreamingText
        streaming={streaming}
        testID="assistant-output"
        text={text}
      />
      {error ? (
        <Text
          accessibilityRole="alert"
          color="destructive"
          testID="assistant-error"
        >
          {error}
        </Text>
      ) : null}
    </Card>
  )
}
