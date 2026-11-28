<template>
  <div class="callback-page">
    <NbMessage v-if="error" variant="error">{{ error }}</NbMessage>
    <p v-else class="callback-loading">
      <NbSpinner size="sm" />
      Signing you in…
    </p>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { EXPECTED_SUB_KEY, STATE_KEY, useAuth } from '@/composables/useAuth'

const route = useRoute()
const router = useRouter()
const { checkAuth, clearLastAccount } = useAuth()

const error = ref<string | null>(null)

onMounted(async () => {
  const token = typeof route.query.token === 'string' ? route.query.token : ''
  const state = typeof route.query.state === 'string' ? route.query.state : ''
  const accordError = typeof route.query.error === 'string' ? route.query.error : ''
  const stored = sessionStorage.getItem(STATE_KEY)
  sessionStorage.removeItem(STATE_KEY)
  // Set only for non-interactive renewals: the daemon must reject a token
  // whose subject differs from the session being renewed.
  const expectedSub = sessionStorage.getItem(EXPECTED_SUB_KEY)
  sessionStorage.removeItem(EXPECTED_SUB_KEY)

  if (accordError) {
    error.value =
      accordError === 'not_a_member'
        ? 'Your account does not have access to this OpenBridge instance.'
        : accordError === 'domain_not_allowed'
          ? 'Your account is not eligible for this OpenBridge instance.'
          : `Sign-in failed: ${accordError}`
    return
  }

  if (!stored || !state || stored !== state) {
    error.value = 'The sign-in request is no longer valid. Please try again.'
    return
  }

  if (!token) {
    error.value = 'Accord did not return an OpenBridge access token.'
    return
  }

  // Exchange the Accord token for a local openbridge session cookie.
  const res = await fetch('/auth/accord/callback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ token, ...(expectedSub ? { expected_sub: expectedSub } : {}) }),
  })
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null
    if (data?.error === 'subject_mismatch') {
      // The renewal came back as a different account. Never adopt it:
      // forget the expectation and restart an interactive login.
      clearLastAccount()
      router.replace({ path: '/login', query: { error: 'account_changed' } })
      return
    }
    error.value =
      data?.error === 'invalid_token'
        ? 'Your Accord sign-in is no longer valid. Please try again.'
        : data?.error === 'wrong_app'
          ? 'The sign-in was issued for a different application. Please try again.'
          : data?.error === 'not_a_member'
            ? 'Your account does not have access to this OpenBridge instance.'
            : 'Sign-in failed. Please try again.'
    return
  }

  await checkAuth()
  // Successful sign-in re-arms the login page's one-shot silent resume.
  sessionStorage.removeItem('openbridge_auto_resume_attempted')
  // The OAuth consent screen sends people through sign-in and expects them
  // back with its request intact. Only that screen may ask, so this can never
  // become a redirect to somewhere a link chose.
  const returnTo = sessionStorage.getItem('openbridge_return_to')
  sessionStorage.removeItem('openbridge_return_to')
  router.replace(returnTo?.startsWith('/oauth/consent?') ? returnTo : '/')
})
</script>

<style scoped lang="scss">
/* A full-page task outside the shell, on the same ground as sign-in. */
.callback-page {
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: var(--nb-spacing-16);
  background: var(--nb-c-bg-soft);
}

.callback-loading {
  display: flex;
  align-items: center;
  gap: var(--nb-spacing-8);
  margin: 0;
  color: var(--nb-c-text-muted);
}
</style>
