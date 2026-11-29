<script setup lang="ts">
import type { AutomationState } from './api/modules/twofa'
import { LoaderCircle, Save } from '@lucide/vue'
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { getAutomation, updateAutomation } from './api/modules/twofa'
import AuthorizationControls from './AuthorizationControls.vue'

const state = ref<AutomationState>()
const enabled = ref(false)
const concurrency = ref(2)
const timeout = ref(30)
const loading = ref(true)
const saving = ref(false)
const error = ref('')
const saved = ref(false)
let active = true
let timer: ReturnType<typeof setTimeout> | undefined
let refreshRequest: ReturnType<typeof getAutomation> | undefined
let requestEpoch = 0
const labels: Record<string, string> = {
  queued: '排队中',
  running: '授权中',
  starting: '启动中',
  login: '填写邮箱',
  password: '验证密码',
  totp: '验证 2FA',
  consent: '确认授权',
  importing: '保存账号',
  succeeded: '已恢复',
  done: '已恢复',
  ready: '待提交',
  exchanging: '提交中',
  stale: '已跳过',
  manual: '需手动确认',
  failed: '失败',
  waiting: '等待人工验证',
  skipped: '已跳过',
  cooldown: '冷却中',
  cancelled: '已取消',
  ineligible: '不符合恢复条件',
}

function date(value?: string | number) {
  if (value === undefined)
    return '暂无'
  const result = new Date(value)
  return Number.isNaN(result.getTime()) ? '暂无' : result.toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
}

function scheduleRefresh() {
  clearTimeout(timer)
  if (active && !saving.value)
    timer = setTimeout(() => void refresh(), 15000)
}

async function refresh() {
  if (!active || saving.value || refreshRequest)
    return
  const epoch = requestEpoch
  const pending = getAutomation()
  refreshRequest = pending
  try {
    const result = await pending
    if (!active || epoch !== requestEpoch)
      return
    if (!state.value) {
      enabled.value = result.settings.enabled
      concurrency.value = result.settings.authorizationConcurrency
      timeout.value = result.settings.inactivityTimeoutSeconds
    }
    state.value = result
    error.value = ''
  }
  catch {
    if (active && epoch === requestEpoch)
      error.value = '后台恢复状态暂不可用'
  }
  finally {
    loading.value = false
    if (refreshRequest === pending)
      refreshRequest = undefined
    scheduleRefresh()
  }
}

async function save() {
  if (saving.value)
    return
  saving.value = true
  requestEpoch++
  clearTimeout(timer)
  saved.value = false
  error.value = ''
  const settings = { enabled: enabled.value, authorizationConcurrency: concurrency.value, inactivityTimeoutSeconds: timeout.value }
  try {
    await refreshRequest?.catch(() => undefined)
    if (!active)
      return
    const result = await updateAutomation(settings)
    if (!active)
      return
    state.value = result
    enabled.value = result.settings.enabled
    concurrency.value = result.settings.authorizationConcurrency
    timeout.value = result.settings.inactivityTimeoutSeconds
    saved.value = true
  }
  catch {
    if (active)
      error.value = '后台恢复设置保存失败'
  }
  finally {
    saving.value = false
    scheduleRefresh()
  }
}

onMounted(() => void refresh())
onBeforeUnmount(() => {
  active = false
  requestEpoch++
  clearTimeout(timer)
})
</script>

<template>
  <section class="flex min-w-0 flex-col gap-3 rounded-cp border border-cp-outline-variant p-4" aria-labelledby="automation-title">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 id="automation-title" class="text-cp-lg font-medium">
        401 自动恢复
      </h2>
      <span v-if="state" class="text-cp-xs text-cp-text-secondary">{{ state.settings.enabled ? '后台已开启' : '后台已关闭' }} · 运行中 {{ state.running }}</span>
    </div>
    <p v-if="loading" class="text-cp-sm text-cp-text-secondary" role="status">
      正在读取后台状态…
    </p>
    <p v-if="error" class="text-cp-sm text-cp-danger" role="alert">
      {{ error }}
    </p>
    <form v-if="state" class="flex flex-col gap-3" @submit.prevent="save">
      <label for="automation-enabled" class="flex items-center gap-2 text-cp-sm">
        <input id="automation-enabled" v-model="enabled" class="size-4 accent-cp-primary" type="checkbox" role="switch" :disabled="saving" @change="saved = false">自动重新授权凭据失效账号
      </label>
      <AuthorizationControls v-model:concurrency="concurrency" v-model:timeout="timeout" id-prefix="automation" :disabled="saving" @update:concurrency="saved = false" @update:timeout="saved = false" />
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="text-cp-xs text-cp-text-secondary">
          由服务器持续运行，关闭页面后仍会继续。需要人工验证的账号将在超时后跳过。
        </p>
        <button class="cp-button cp-button-secondary inline-flex items-center gap-2" type="submit" :disabled="saving" :aria-busy="saving">
          <LoaderCircle v-if="saving" class="size-4 cp-spin" aria-hidden="true" /><Save v-else class="size-4" aria-hidden="true" />{{ saving ? '保存中…' : '保存设置' }}
        </button>
      </div>
      <p v-if="saved" class="text-cp-xs text-cp-success" role="status">
        后台恢复设置已保存
      </p>
    </form>
    <div v-if="state" class="flex flex-col gap-2 border-t border-cp-outline-variant pt-3 text-cp-xs text-cp-text-secondary">
      <span>最近检查：{{ date(state.lastCheckedAt) }}</span>
      <p v-if="state.lastError" class="break-words text-cp-danger">
        {{ state.lastError }}
      </p>
      <ul v-if="state.items.length" class="divide-y divide-cp-outline-variant">
        <li v-for="item in state.items" :key="item.accountId" class="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
          <span class="min-w-0 flex-1 truncate">{{ item.accountId }}</span>
          <span>{{ labels[item.status] || item.status }} · 已尝试 {{ item.attempts }} 次</span>
          <span v-if="item.nextAttemptAt" class="basis-full">下次尝试：{{ date(item.nextAttemptAt) }}</span>
          <span v-if="item.message" class="basis-full break-words">{{ item.message }}</span>
        </li>
      </ul>
    </div>
  </section>
</template>
