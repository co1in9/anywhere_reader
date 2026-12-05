<script setup>
defineProps({
  connection: { type: Object, required: true },
  busy: Boolean
})
const emit = defineEmits(['recover'])
</script>

<template>
  <button
    v-if="connection.status === 'offline' || connection.status === 'recovering'"
    type="button"
    class="inline-flex shrink-0 items-center justify-center rounded-md p-1 text-amber-600 hover:bg-amber-500/15 disabled:opacity-50"
    :disabled="busy || connection.status === 'recovering'"
    :aria-label="connection.status === 'recovering' ? '正在连接 WebDAV' : '离线模式，恢复同步'"
    :title="connection.status === 'recovering' ? '正在连接 WebDAV' : ['离线模式，点击恢复同步', connection.error].filter(Boolean).join('：')"
    @click="emit('recover')"
  >
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      class="h-4 w-4"
      :class="{ 'motion-safe:animate-spin': connection.status === 'recovering' }"
    >
      <path v-if="connection.status === 'recovering'" d="M21 12a9 9 0 1 1-9-9" />
      <path v-else d="M17.5 17.5H7a5 5 0 0 1-2.8-9.1M9.5 5.5a6 6 0 0 1 8 4.5H18a4 4 0 0 1 3.5 6M3 3l18 18" />
    </svg>
  </button>
</template>
