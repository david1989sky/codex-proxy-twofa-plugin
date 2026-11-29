<script setup lang="ts">
defineProps<{ idPrefix: string, disabled?: boolean }>()
const concurrency = defineModel<number>('concurrency', { required: true })
const timeout = defineModel<number>('timeout', { required: true })
</script>

<template>
  <div class="flex flex-wrap gap-x-5 gap-y-3">
    <label :for="`${idPrefix}-concurrency`" class="flex items-center gap-2 text-cp-sm">
      授权并发
      <input :id="`${idPrefix}-concurrency`" v-model.number="concurrency" class="w-20 rounded-cp border border-cp-outline bg-cp-surface px-2 py-1.5 text-cp-sm" type="number" min="1" max="5" step="1" required :disabled="disabled">
    </label>
    <label :for="`${idPrefix}-timeout`" class="flex items-center gap-2 text-cp-sm">
      无操作跳过（秒）
      <input :id="`${idPrefix}-timeout`" v-model.number="timeout" class="w-20 rounded-cp border border-cp-outline bg-cp-surface px-2 py-1.5 text-cp-sm" type="number" min="5" max="600" step="1" required :disabled="disabled">
    </label>
  </div>
</template>
