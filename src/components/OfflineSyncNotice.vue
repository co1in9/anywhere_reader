<script setup>
defineProps({
  connection: { type: Object, required: true },
  busy: Boolean
})
const emit = defineEmits(['recover'])
</script>

<template>
  <div
    v-if="connection.status === 'offline' || connection.status === 'recovering'"
    role="status"
    class="flex items-center gap-2 bg-amber-50 px-3 py-2 text-sm text-amber-900"
  >
    <span class="flex-1">
      离线模式<span v-if="connection.error">：{{ connection.error }}</span>
    </span>
    <button
      class="shrink-0 underline disabled:opacity-50"
      :disabled="busy || connection.status === 'recovering'"
      @click="emit('recover')"
    >
      {{ connection.status === 'recovering' ? '正在连接…' : '恢复同步' }}
    </button>
  </div>
</template>
