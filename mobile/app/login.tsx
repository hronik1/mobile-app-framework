import { useState } from "react"

import { useAuth } from "../src/lib/auth"
import { Button, Input, Screen, Text } from "../src/ui"

export default function Login() {
  const { login } = useAuth()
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

  return (
    <Screen>
      <Text variant="title">Sign in</Text>
      <Input
        autoCapitalize="none"
        autoComplete="email"
        autoCorrect={false}
        keyboardType="email-address"
        label="Email"
        onChangeText={setEmail}
        testID="email-input"
        value={email}
      />
      <Input
        autoComplete="current-password"
        label="Password"
        onChangeText={setPassword}
        onSubmitEditing={submit}
        secureTextEntry
        testID="password-input"
        value={password}
      />
      {error ? (
        <Text
          accessibilityRole="alert"
          color="destructive"
          testID="login-error"
        >
          {error}
        </Text>
      ) : null}
      <Button
        disabled={incomplete || pending}
        onPress={submit}
        testID="login-button"
        title={pending ? "Signing in" : "Sign in"}
      />
    </Screen>
  )
}
