import { useState } from "react"
import { Text, TextInput, View } from "react-native"

import { useAuth } from "../src/lib/auth"
import { Button } from "../src/ui/Button"
import { layout, useColors } from "../src/ui/theme"

export default function Login() {
  const { login } = useAuth()
  const colors = useColors()
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const incomplete = !email.trim() || !password

  async function submit() {
    if (incomplete || pending) return
    setPending(true)
    setError(null)
    try {
      const result = await login(email.trim(), password)
      if (!result.ok) setError(result.message)
    } catch {
      setError("Sign in failed. Try again.")
    } finally {
      setPending(false)
    }
  }

  const input = [
    layout.input,
    { borderColor: colors.border, color: colors.foreground },
  ]
  return (
    <View style={layout.screen}>
      <Text
        accessibilityRole="header"
        style={[layout.title, { color: colors.foreground }]}
      >
        Sign in
      </Text>
      <TextInput
        accessibilityLabel="Email"
        autoCapitalize="none"
        autoComplete="email"
        autoCorrect={false}
        keyboardType="email-address"
        onChangeText={setEmail}
        placeholder="Email"
        placeholderTextColor={colors.border}
        style={input}
        testID="email-input"
        value={email}
      />
      <TextInput
        accessibilityLabel="Password"
        autoComplete="current-password"
        onChangeText={setPassword}
        onSubmitEditing={submit}
        placeholder="Password"
        placeholderTextColor={colors.border}
        secureTextEntry
        style={input}
        testID="password-input"
        value={password}
      />
      {error ? (
        <Text
          accessibilityRole="alert"
          style={{ color: colors.destructive }}
          testID="login-error"
        >
          {error}
        </Text>
      ) : null}
      <Button
        disabled={incomplete || pending}
        label={pending ? "Signing in" : "Sign in"}
        onPress={submit}
        testID="login-button"
      />
    </View>
  )
}
