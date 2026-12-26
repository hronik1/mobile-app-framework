import { useCallback, useEffect, useState } from "react"
import { View } from "react-native"

import { lastRecordedTraceId } from "../api/traceparent"
import { type ItemPublic, ItemsService } from "../client"
import { Button, Card, Input, ListRow, Text, useTheme } from "../ui"

export function ItemsCard() {
  const { spacing } = useTheme()
  const [items, setItems] = useState<ItemPublic[]>([])
  const [title, setTitle] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [traceId, setTraceId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    const { data } = await ItemsService.readItems({ throwOnError: false })
    if (data) {
      setItems(data.data)
    } else {
      setError("Could not load items")
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  async function create() {
    const trimmed = title.trim()
    if (trimmed.length === 0) return
    setError(null)
    const { data } = await ItemsService.createItem({
      body: { title: trimmed },
      throwOnError: false,
    })
    setTraceId(lastRecordedTraceId())
    if (!data) {
      setError("Could not create the item")
      return
    }
    setTitle("")
    await refresh()
  }

  return (
    <Card testID="items">
      <Text variant="label">Items</Text>
      <Input
        label="New item"
        onChangeText={setTitle}
        onSubmitEditing={create}
        testID="item-title-input"
        value={title}
      />
      <View style={{ flexDirection: "row", gap: spacing.sm }}>
        <Button
          disabled={title.trim().length === 0}
          onPress={create}
          testID="item-create-button"
          title="Add item"
        />
      </View>
      {error ? (
        <Text
          accessibilityRole="alert"
          color="destructive"
          testID="items-error"
        >
          {error}
        </Text>
      ) : null}
      {items.length === 0 ? (
        <Text color="muted-foreground" testID="items-empty">
          No items yet
        </Text>
      ) : (
        <View testID="items-list">
          {items.map((item) => (
            <ListRow key={item.id} testID="item-row" title={item.title} />
          ))}
        </View>
      )}
      {traceId ? (
        <Text testID="last-trace-id" variant="caption">
          {traceId}
        </Text>
      ) : null}
    </Card>
  )
}
