<template>
  <NbConsent
    v-model:selected="selected"
    page
    :state="state"
    :client-name="clientName"
    product-name="OpenBridge"
    product-icon="/logo.svg"
    :account="email || undefined"
    :permissions="PERMISSIONS"
    :options="OPTIONS"
    :return-host="redirectHost || undefined"
    :revoke-hint="`You can disconnect ${clientName} from Settings at any time.`"
    :reason="reason || undefined"
    :busy="deciding"
    @approve="decide('approve')"
    @deny="decide('deny')"
    @sign-in="signIn"
  />
</template>

<script setup lang="ts">
/**
 * The OAuth consent screen, reached by redirect from GET /oauth/authorize,
 * after Tally's (tally/apps/web/src/views/OAuthConsentView.vue).
 *
 * The daemon owns the truth: /oauth/context validates the request, and the
 * decision is a real form post to POST /oauth/authorize, because approval
 * answers with a redirect back to the connecting application that the browser
 * itself has to follow. Read only is the default, and control is a separate,
 * explicit choice.
 *
 * How the question is asked is the library's (NbConsent), the same in every
 * Nubisco product. What is asked is here: the permissions and the one option.
 */
import { computed, ref } from 'vue'
import * as iconEye from '@nubisco/ui/icons/eye'
import * as iconHistory from '@nubisco/ui/icons/clock-counter-clockwise'
import * as iconScroll from '@nubisco/ui/icons/scroll'
import type { IConsentOption, IConsentPermission } from '@nubisco/ui'
import { useRoute, useRouter } from 'vue-router'

const route = useRoute()
const router = useRouter()

const PARAMS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'scope',
  'state',
  'code_challenge',
  'code_challenge_method',
] as const

/** What a connected application can always do: read, and nothing else. */
const PERMISSIONS: IConsentPermission[] = [
  { label: 'See your devices and their current readings', icon: iconEye },
  { label: 'Read recorded history and events', icon: iconHistory },
  { label: 'Read the bridge logs', icon: iconScroll },
]

/** Control is never part of the request. The person adds it, or does not. */
const CONTROL = 'control'
const OPTIONS: IConsentOption[] = [
  {
    id: CONTROL,
    label: 'Also allow it to operate devices',
    helper: 'Switch, open and adjust anything the plugins on this bridge control.',
    warningTitle: 'This includes gates and locks',
    warning: 'It will be able to open them without asking you here again.',
  },
]

const state = ref<'loading' | 'invalid' | 'signed-out' | 'consent'>('loading')
const clientName = ref('')
const email = ref('')
const redirectHost = ref('')
const reason = ref('')
const selected = ref<string[]>([])
const allowControl = computed(() => selected.value.includes(CONTROL))
/** The form post is on its way: no second answer. */
const deciding = ref(false)

function params(): URLSearchParams {
  const qs = new URLSearchParams()
  for (const k of PARAMS) {
    const v = route.query[k]
    if (typeof v === 'string' && v) qs.set(k, v)
  }
  return qs
}

async function load() {
  try {
    const res = await fetch(`/oauth/context?${params().toString()}`)
    const ctx = (await res.json()) as {
      ok: boolean
      reason?: string
      clientName?: string
      redirectHost?: string
      email?: string | null
      signedIn?: boolean
    }
    if (!ctx.ok) {
      reason.value = ctx.reason ?? ''
      state.value = 'invalid'
      return
    }
    clientName.value = ctx.clientName || 'This application'
    redirectHost.value = ctx.redirectHost ?? ''
    email.value = ctx.email ?? ''
    state.value = ctx.signedIn ? 'consent' : 'signed-out'
  } catch {
    state.value = 'invalid'
  }
}
void load()

/** Back here afterwards, parameters intact. AuthCallbackView honours this one path only. */
function signIn() {
  try {
    sessionStorage.setItem('openbridge_return_to', `/oauth/consent?${params().toString()}`)
  } catch {
    /* storage unavailable: the person lands on the dashboard and starts again */
  }
  void router.push('/login')
}

/** Only a real form post lets the browser follow the redirect to the application. */
function decide(decision: 'approve' | 'deny') {
  if (deciding.value) return
  deciding.value = true
  const form = document.createElement('form')
  form.method = 'post'
  form.action = '/oauth/authorize'
  const add = (name: string, value: string) => {
    const input = document.createElement('input')
    input.type = 'hidden'
    input.name = name
    input.value = value
    form.appendChild(input)
  }
  for (const [k, v] of params()) add(k, v)
  add('decision', decision)
  add('access', allowControl.value ? 'control' : 'read')
  document.body.appendChild(form)
  form.submit()
}
</script>
