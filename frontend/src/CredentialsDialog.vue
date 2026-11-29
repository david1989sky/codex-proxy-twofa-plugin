<script setup lang="ts">
import type { AccountCredentials, SavedTwoFaAccount } from './api/modules/twofa'
import { Check, Copy, Eye, EyeOff, LoaderCircle, X } from '@lucide/vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { viewTwoFaCredentials } from './api/modules/twofa'
import { copyText } from './clipboard.mjs'

const props = defineProps<{ account: SavedTwoFaAccount }>()
const emit = defineEmits<{ close: [] }>()
const dialog = ref<HTMLDialogElement>()
const credentials = ref<AccountCredentials>()
const revealed = ref<Record<string, boolean>>({})
const copied = ref('')
const error = ref('')
const loading = ref(true)
const now = ref(Date.now())
let active = true
let refreshing = false
let nextRefreshAt = 0
let interval: ReturnType<typeof setInterval> | undefined
let copiedTimer: ReturnType<typeof setTimeout> | undefined
const fields = [
  { key: 'email', label: '邮箱' },
  { key: 'password', label: '密码' },
  { key: 'totpSecret', label: '2FA 密钥' },
  { key: 'totpCode', label: '当前验证码' },
  { key: 'refreshToken', label: 'Refresh Token' },
  { key: 'fullCredentials', label: '完整凭据' },
] as const
const seconds = computed(() => Math.max(0, Math.ceil(((credentials.value?.totpExpiresAt || 0) - now.value) / 1000)))

async function fetchCredentials() {
  if (!active || refreshing)
    return
  refreshing = true
  try {
    const result = await viewTwoFaCredentials(props.account.id)
    if (!active)
      return
    credentials.value = result
    error.value = ''
  }
  catch {
    if (active) {
      credentials.value = undefined
      error.value = '凭据读取失败，请关闭后重试'
    }
  }
  finally {
    refreshing = false
    loading.value = false
    nextRefreshAt = Date.now() + 5000
  }
}

function close() {
  if (!active)
    return
  active = false
  clearInterval(interval)
  clearTimeout(copiedTimer)
  credentials.value = undefined
  revealed.value = {}
  copied.value = ''
  dialog.value?.close()
  emit('close')
}

async function copy(key: keyof AccountCredentials) {
  if (key === 'totpCode' && !seconds.value)
    return
  const value = credentials.value?.[key]
  if (typeof value !== 'string' || !value)
    return
  try {
    await copyText(value)
    if (!active)
      return
    copied.value = key
    clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => {
      copied.value = ''
    }, 1500)
  }
  catch {
    error.value = '复制失败，请检查剪贴板权限'
  }
}

onMounted(async () => {
  await nextTick()
  if (!active)
    return
  dialog.value?.showModal()
  void fetchCredentials()
  interval = setInterval(() => {
    now.value = Date.now()
    if (credentials.value && now.value >= credentials.value.totpExpiresAt && now.value >= nextRefreshAt)
      void fetchCredentials()
  }, 500)
})
onBeforeUnmount(() => {
  active = false
  clearInterval(interval)
  clearTimeout(copiedTimer)
  credentials.value = undefined
  revealed.value = {}
})
</script>

<template>
  <dialog ref="dialog" class="max-h-[calc(100dvh-2rem)] w-[min(42rem,calc(100vw-2rem))] overflow-y-auto rounded-cp border border-cp-outline-variant bg-cp-surface p-4 text-cp-text backdrop:bg-black/50" aria-labelledby="credentials-title" @cancel.prevent="close" @close="close">
    <div class="flex items-center justify-between gap-3">
      <h2 id="credentials-title" class="text-cp-lg font-medium">
        账号凭据
      </h2>
      <button class="cp-button cp-button-tertiary inline-flex size-8 shrink-0 items-center justify-center p-0" type="button" aria-label="关闭凭据" title="关闭凭据" @click="close">
        <X class="size-4" aria-hidden="true" />
      </button>
    </div>
    <p v-if="loading" class="mt-4 flex items-center gap-2 text-cp-sm text-cp-text-secondary" role="status">
      <LoaderCircle class="size-4 cp-spin" aria-hidden="true" />正在读取凭据…
    </p>
    <p v-if="error" class="mt-3 text-cp-sm text-cp-danger" role="alert">
      {{ error }}
    </p>
    <dl v-if="credentials" class="mt-4 divide-y divide-cp-outline-variant">
      <div v-for="field in fields" :key="field.key" class="py-3 first:pt-0">
        <dt class="flex flex-wrap items-center justify-between gap-2 text-cp-sm">
          <span>{{ field.label }}<span v-if="field.key === 'totpCode'" class="ml-2 text-cp-xs text-cp-text-secondary" aria-live="off">{{ seconds ? `${seconds} 秒后更新` : '正在更新' }}</span></span>
          <span v-if="credentials[field.key]" class="inline-flex items-center gap-1">
            <button class="cp-button cp-button-tertiary inline-flex size-8 items-center justify-center p-0" type="button" :aria-label="`${revealed[field.key] ? '隐藏' : '显示'}${field.label}`" :title="`${revealed[field.key] ? '隐藏' : '显示'}${field.label}`" @click="revealed[field.key] = !revealed[field.key]">
              <EyeOff v-if="revealed[field.key]" class="size-4" aria-hidden="true" /><Eye v-else class="size-4" aria-hidden="true" />
            </button>
            <button class="cp-button cp-button-tertiary inline-flex size-8 items-center justify-center p-0" type="button" :disabled="field.key === 'totpCode' && !seconds" :aria-label="`复制${field.label}`" :title="copied === field.key ? '已复制' : `复制${field.label}`" @click="copy(field.key)">
              <Check v-if="copied === field.key" class="size-4" aria-hidden="true" /><Copy v-else class="size-4" aria-hidden="true" />
            </button>
          </span>
        </dt>
        <dd class="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-all rounded-cp bg-cp-surface-container px-2 py-2 font-mono text-cp-sm" :data-credential-field="field.key">
          {{ field.key === 'totpCode' && !seconds ? '正在更新' : credentials[field.key] ? revealed[field.key] ? credentials[field.key] : '••••••••' : '暂无' }}
        </dd>
      </div>
    </dl>
    <p class="sr-only" aria-live="polite">
      {{ copied ? '已复制' : '' }}
    </p>
  </dialog>
</template>
