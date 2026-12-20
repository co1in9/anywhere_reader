<script setup>
import { ref, computed, nextTick, watch, onBeforeUnmount } from 'vue'
import { notify, errorText, pulse } from '../reader/feedback.js'
import { canInstall, promptInstall, isNativeApp } from '../reader/pwa.js'
import logoUrl from '../assets/logo.png'
import OfflineSyncButton from './OfflineSyncButton.vue'

const props = defineProps({
  books: { type: Array, default: () => [] },
  progress: { type: Object, default: () => ({}) },
  webdavConfigured: { type: Boolean, default: false },
  connection: { type: Object, required: true },
  sync: {
    type: Object,
    default: () => ({ running: false, message: '', error: '' })
  },
  transfer: {
    type: Object,
    default: () => ({ running: false, message: '', failed: [] })
  }
})
const emit = defineEmits([
  'file',
  'open',
  'delete',
  'sync',
  'recover-sync',
  'settings',
  'backup',
  'restore',
  'retry-import',
  'status',
  'restore-book',
  'purge-book'
])

const dragging = ref(false)
const error = ref('')
const fileInput = ref(null)

const query = ref('')
const searchVisible = ref(false)
const searchField = ref(null)
const options = ref(null)
const actions = ref(null)
const current = ref(null)
const selected = ref(new Set())
let pressTimer
let pressStart
let held = false
function cancelPress() {
  clearTimeout(pressTimer)
  pressStart = null
}
function startPress(event, book) {
  cancelPress()
  held = false
  if (book.removedAt || event.button !== 0 || event.target.closest('button'))
    return
  pressStart = event
  pressTimer = setTimeout(() => {
    held = true
    toggle(book.id)
  }, 480)
}
function movePress(event) {
  if (
    pressStart &&
    Math.hypot(
      event.clientX - pressStart.clientX,
      event.clientY - pressStart.clientY
    ) > 10
  )
    cancelPress()
}
function toggle(id) {
  if (selected.value.has(id)) selected.value.delete(id)
  else selected.value.add(id)
  pulse()
}
function clickCard(book) {
  if (!held) activate(book)
  held = false
}
function openRecycleBin() {
  filter.value = 'removed'
  options.value.close()
}
function bookAction(action, status) {
  actions.value.close()
  const id = current.value.id
  if (action === 'select') toggle(id)
  else if (action === 'status') emit(action, id, status)
  else emit(action, [id])
}
function activate(book) {
  if (book.removedAt) return
  if (selected.value.size) toggle(book.id)
  else emit('open', book.id)
}
function batch(action) {
  const ids = [...selected.value]
  selected.value.clear()
  if (action === 'status') emit('status', ids, 'finished')
  else emit(action, ids)
}
const compact = ref(true)
const states = {
  all: '全部',
  reading: '在读',
  unread: '未读',
  finished: '已读'
}
function toggleSearch() {
  searchVisible.value = !searchVisible.value
  if (searchVisible.value) nextTick(() => searchField.value.focus())
  else query.value = ''
}
function showActions(book) {
  current.value = book
  actions.value.showModal()
}
function back() {
  if (actions.value.open) actions.value.close()
  else if (options.value.open) options.value.close()
  else if (selected.value.size) selected.value.clear()
  else if (searchVisible.value) toggleSearch()
  else if (filter.value === 'removed') filter.value = 'all'
  else return false
  return true
}
defineExpose({ back })
const sort = ref('recent')
const filter = ref('all')
const backupInput = ref(null)
const storageInfo = ref('')
const persistent = ref(false)
const activeBooks = computed(() =>
  props.books.filter((b) => !b.removedAt && !b.purged)
)
const hasBooks = computed(() => activeBooks.value.length > 0)
function stateOf(book) {
  const p = props.progress[book.id]
  return (
    p?.status ||
    ((p?.percentage || 0) >= 99 ? 'finished' : p?.cfi ? 'reading' : 'unread')
  )
}
const displayedBooks = computed(() => {
  const q = query.value.trim().toLocaleLowerCase()
  return props.books
    .filter((b) => !b.purged)
    .filter((b) => (filter.value === 'removed' ? b.removedAt : !b.removedAt))
    .filter(
      (b) =>
        !q || `${b.title} ${b.author} ${b.name}`.toLocaleLowerCase().includes(q)
    )
    .filter(
      (b) =>
        ['all', 'removed'].includes(filter.value) || stateOf(b) === filter.value
    )
    .slice()
    .sort((a, b) =>
      sort.value === 'title'
        ? a.title.localeCompare(b.title, 'zh-CN')
        : sort.value === 'added'
          ? b.addedAt - a.addedAt
          : (props.progress[b.id]?.updatedAt || b.addedAt) -
            (props.progress[a.id]?.updatedAt || a.addedAt)
    )
})
watch(displayedBooks, (items) => {
  cancelPress()
  const visible = new Set(items.map((b) => b.id))
  for (const id of selected.value)
    if (!visible.has(id)) selected.value.delete(id)
})
const lastBook = computed(
  () =>
    activeBooks.value
      .filter((b) => props.progress[b.id]?.cfi && stateOf(b) !== 'finished')
      .sort(
        (a, b) =>
          props.progress[b.id].updatedAt - props.progress[a.id].updatedAt
      )[0]
)
async function inspectStorage() {
  try {
    const estimate = await navigator.storage?.estimate?.()
    if (estimate)
      storageInfo.value = `已用 ${(estimate.usage / 1024 / 1024).toFixed(1)} MB / 约 ${(estimate.quota / 1024 / 1024 / 1024).toFixed(1)} GB`
    persistent.value = (await navigator.storage?.persisted?.()) || false
  } catch (e) {
    notify(errorText(e))
  }
}
async function persistStorage() {
  try {
    persistent.value = (await navigator.storage?.persist?.()) || false
    notify(
      persistent.value
        ? '已启用持久存储，仍建议定期备份。'
        : '浏览器未批准持久存储，请定期导出备份。',
      'info'
    )
  } catch (e) {
    notify(errorText(e))
  }
}
inspectStorage()

function isEpub(file) {
  return (
    file &&
    (file.type === 'application/epub+zip' ||
      file.name.toLowerCase().endsWith('.epub'))
  )
}

function handleFiles(files) {
  error.value = ''
  const valid = []
  for (const file of files) {
    if (!isEpub(file)) {
      error.value = '请选择有效的 .epub 文件'
      continue
    }
    valid.push(file)
  }
  if (valid.length) emit('file', valid)
}

function onDrop(e) {
  dragging.value = false
  handleFiles(e.dataTransfer.files)
}

function onBackupChange(e) {
  if (e.target.files[0]) emit('restore', e.target.files[0])
  e.target.value = ''
}
function onChange(e) {
  handleFiles(e.target.files)
  e.target.value = ''
}

function pct(id) {
  return Math.round(props.progress[id]?.percentage || 0)
}

const coverCache = new Map()

function coverOf(book) {
  if (!book.cover) {
    if (coverCache.has(book.id)) {
      URL.revokeObjectURL(coverCache.get(book.id).url)
      coverCache.delete(book.id)
    }
    return null
  }
  const cached = coverCache.get(book.id)
  if (
    cached &&
    cached.size === book.cover.size &&
    cached.type === book.cover.type
  ) {
    return cached.url
  }
  if (cached) URL.revokeObjectURL(cached.url)
  const url = URL.createObjectURL(book.cover)
  coverCache.set(book.id, { size: book.cover.size, type: book.cover.type, url })
  return url
}

onBeforeUnmount(() => {
  cancelPress()
  for (const { url } of coverCache.values()) {
    URL.revokeObjectURL(url)
  }
  coverCache.clear()
})
</script>

<template>
  <div
    class="library safe-x safe-bottom min-h-full bg-zinc-50 text-zinc-800"
    @dragover.prevent="dragging = true"
    @dragenter.prevent="dragging = true"
    @dragleave.prevent="dragging = false"
    @drop.prevent="onDrop"
  >
    <!-- Top bar -->
    <header
      class="library-header sticky top-0 z-10 flex items-center gap-1 border-b border-zinc-200 bg-white/90 px-3 pb-3 backdrop-blur"
    >
      <img
        :src="logoUrl"
        alt="Anywhere Reader"
        class="h-9 w-9 object-contain"
      />
      <h1
        class="min-w-0 flex-1 truncate text-base font-bold tracking-tight sm:text-lg"
      >
        <span class="sm:hidden">书架</span
        ><span class="hidden sm:inline">Anywhere Reader</span>
      </h1>

      <span
        v-if="sync.message"
        class="hidden text-sm text-zinc-600 lg:inline"
        >{{ sync.message }}</span
      >
      <span v-if="sync.error" class="hidden text-sm text-red-600 lg:inline">{{
        sync.error
      }}</span>

      <button aria-label="搜索书架" @click="toggleSearch">
        <svg
          class="mx-auto size-5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
        >
          <circle cx="10" cy="10" r="7" />
          <path d="M15 15l6 6" />
        </svg>
      </button>
      <button
        aria-label="书架选项"
        class="text-xl"
        @click="options.showModal()"
      >
        ⋯
      </button>
      <OfflineSyncButton
        v-if="
          connection.status === 'offline' || connection.status === 'recovering'
        "
        :connection="connection"
        :busy="sync.running"
        class="min-h-9 min-w-9 border border-amber-200"
        @recover="emit('recover-sync')"
      />
      <button
        v-else
        class="flex items-center gap-1.5 rounded-lg border border-zinc-200 px-3 py-1.5 text-sm font-medium transition-colors hover:bg-zinc-100 disabled:opacity-50"
        :disabled="connection.status !== 'online' || sync.running"
        :title="webdavConfigured ? '与 WebDAV 同步' : '请先配置 WebDAV'"
        @click="emit('sync')"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          class="h-4 w-4"
          :class="sync.running ? 'animate-spin' : ''"
        >
          <path
            d="M21 12a9 9 0 0 1-9 9c-2.5 0-4.8-1-6.4-2.7M3 12a9 9 0 0 1 9-9c2.5 0 4.8 1 6.4 2.7"
          />
          <polyline points="21 3 21 9 15 9" />
          <polyline points="3 21 3 15 9 15" />
        </svg>
        <span class="hidden sm:inline">同步</span>
      </button>

      <button
        class="rounded-lg border border-zinc-200 p-2 transition-colors hover:bg-zinc-100"
        title="WebDAV 设置"
        @click="emit('settings')"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          class="h-5 w-5"
        >
          <circle cx="12" cy="12" r="3" />
          <path
            d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
          />
        </svg>
      </button>
    </header>

    <div class="mx-auto max-w-6xl px-4 pt-4">
      <div
        v-if="connection.status === 'online' && (sync.message || sync.error)"
        role="status"
        class="mb-3 flex items-center gap-2 rounded-lg bg-white p-3 text-sm"
        :class="sync.error ? 'text-red-700' : 'text-zinc-600'"
      >
        <span class="flex-1">{{ sync.error || sync.message }}</span><button
          v-if="sync.error"
          :disabled="sync.running"
          class="underline"
          @click="emit('sync')"
        >
          重试
        </button>
      </div>
      <div
        v-if="transfer.message"
        role="status"
        class="mb-3 rounded-lg bg-violet-50 p-3 text-sm text-violet-800"
      >
        {{ transfer.message }}
        <ul v-if="transfer.failed.length" class="mt-2 list-inside list-disc">
          <li v-for="failure in transfer.failed" :key="failure.file.name">
            {{ failure.file.name }}：{{ failure.message }}
          </li>
        </ul>
        <button
          v-if="transfer.failed.length"
          :disabled="transfer.running"
          class="mt-2 underline"
          @click="emit('retry-import')"
        >
          重试失败项
        </button>
      </div>
      <button
        v-if="lastBook && filter === 'all' && !query && !selected.size"
        class="mb-4 flex w-full items-center justify-between gap-3 rounded-xl border border-violet-200 bg-violet-50 p-4 text-left"
        @click="emit('open', lastBook.id)"
      >
        <img
          v-if="coverOf(lastBook)"
          class="h-20 w-14 rounded object-cover shadow"
          :src="coverOf(lastBook)"
          alt=""
        />
        <span
          v-else
          class="grid h-20 w-14 shrink-0 place-items-center rounded bg-violet-600 text-xl text-white"
          >{{ lastBook.title[0] }}</span
        >
        <span class="min-w-0 flex-1"
          ><span class="block text-xs text-violet-700"
            >继续阅读 · {{ pct(lastBook.id) }}%</span
          ><span class="block truncate font-semibold">{{
            lastBook.title
          }}</span></span
        ><span class="shrink-0 text-sm text-violet-700">继续 →</span>
      </button>
      <input
        v-if="searchVisible"
        ref="searchField"
        v-model="query"
        type="search"
        aria-label="搜索书籍"
        placeholder="搜索书名或作者"
        class="mb-2 w-full rounded-xl border border-zinc-200 bg-white px-3"
        @keydown.esc="toggleSearch"
      />
      <nav v-if="hasBooks || filter === 'removed'" class="flex gap-1 text-sm">
        <button v-if="filter === 'removed'" @click="filter = 'all'">
          ‹ 回收站 · 返回书架
        </button>
        <template v-else>
          <button
            v-for="(label, key) in states"
            :key="key"
            :aria-pressed="filter === key"
            class="flex-1 rounded-xl"
            :class="
              filter === key
                ? 'bg-violet-100 font-semibold text-violet-800'
                : 'text-zinc-600'
            "
            @click="filter = key"
          >
            {{ label }}
          </button>
        </template>
      </nav>
      <dialog ref="options" aria-label="书架选项" @click.self="options.close()">
        <div class="p-4">
          <div class="flex items-center justify-between">
            <strong>书架选项</strong
            ><button aria-label="关闭书架选项" @click="options.close()">
              完成
            </button>
          </div>
          <label class="flex items-center justify-between"
            >排序<select v-model="sort" aria-label="书架排序">
              <option value="recent">最近阅读</option>
              <option value="added">最近添加</option>
              <option value="title">书名</option>
            </select></label
          >
          <label class="flex items-center justify-between"
            >视图<select v-model="compact" aria-label="书架视图">
              <option :value="true">紧凑</option>
              <option :value="false">大封面</option>
            </select></label
          >
          <button
            class="block"
            @click="openRecycleBin"
          >
            回收站
          </button>
          <button
            v-if="canInstall"
            class="flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-violet-700"
            title="安装为应用"
            @click="promptInstall()"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              class="h-4 w-4"
            >
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
            安装
          </button>

          <details
            class="mt-3 rounded-lg border border-zinc-200 bg-white p-3 text-sm"
            @toggle="inspectStorage"
          >
            <summary class="cursor-pointer font-medium">备份与存储</summary>
            <p class="my-2 text-xs text-zinc-600">
              {{ storageInfo }}{{ persistent ? ' · 已启用持久存储' : '' }}
            </p>
            <div class="flex flex-wrap gap-2">
              <button
                class="rounded border px-3 py-2 disabled:opacity-50"
                :disabled="transfer.running"
                @click="emit('backup')"
              >
                导出备份</button
              ><button
                class="rounded border px-3 py-2 disabled:opacity-50"
                :disabled="transfer.running"
                @click="backupInput.click()"
              >
                恢复备份</button
              ><button
                v-if="!persistent"
                class="rounded border px-3 py-2"
                @click="persistStorage"
              >
                保护本地存储
              </button>
            </div>
            <p class="mt-2 text-xs text-zinc-600">
              备份包含书籍、进度、书签和阅读设置，不包含 WebDAV 密码。
            </p>
            <p v-if="!isNativeApp" class="mt-2 text-xs text-zinc-600">
              iPhone / iPad：Safari 分享菜单 → 添加到主屏幕，即可安装。
            </p>
          </details>
        </div>
      </dialog>
      <dialog ref="actions" aria-label="书籍操作" @click.self="actions.close()">
        <div v-if="current" class="p-4">
          <div class="flex items-center justify-between">
            <strong class="break-all">{{ current.title }}</strong
            ><button aria-label="关闭书籍操作" @click="actions.close()">
              ✕
            </button>
          </div>
          <p class="my-2 text-sm text-zinc-500">
            {{ current.author || '未知作者' }} · {{ pct(current.id) }}%
          </p>
          <div class="flex gap-2">
            <button
              v-for="key in ['unread', 'reading', 'finished']"
              :key="key"
              class="flex-1 rounded-lg border border-zinc-200"
              :class="{ 'bg-violet-100': stateOf(current) === key }"
              @click="bookAction('status', key)"
            >
              {{ states[key] }}
            </button>
          </div>
          <button
            class="block"
            @click="bookAction('select')"
          >
            多选
          </button>
          <button
            class="block"
            @click="bookAction('backup')"
          >
            导出 EPUB 压缩包
          </button>
          <button
            class="block text-red-700"
            @click="bookAction('delete')"
          >
            移至回收站
          </button>
        </div>
      </dialog>
    </div>

    <!-- Empty state -->
    <div
      v-if="!hasBooks && filter !== 'removed'"
      class="flex flex-col items-center justify-center px-6 py-24"
    >
      <button
        type="button"
        class="group w-full max-w-xl cursor-pointer rounded-2xl border-2 border-dashed bg-white px-8 py-16 text-center transition-colors"
        :class="
          dragging
            ? 'border-violet-500 bg-violet-50'
            : 'border-zinc-300 hover:border-violet-400'
        "
        @click="fileInput.click()"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
          class="mx-auto h-12 w-12 text-zinc-500 transition-colors group-hover:text-violet-500"
        >
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="17 8 12 3 7 8" />
          <line x1="12" y1="3" x2="12" y2="15" />
        </svg>
        <p class="mt-4 text-lg font-medium text-zinc-700">
          点击选择，或将 EPUB 文件拖拽到此处
        </p>
        <p class="mt-1 text-sm text-zinc-500">
          书籍保存在浏览器中；配置 WebDAV 后可跨设备同步
        </p>
      </button>
      <p v-if="error" class="mt-4 text-sm font-medium text-red-500">
        {{ error }}
      </p>
    </div>

    <!-- Book grid -->
    <div v-else class="mx-auto max-w-6xl px-4 py-6">
      <p v-if="error" class="mb-4 text-sm font-medium text-red-500">
        {{ error }}
      </p>
      <p v-if="!displayedBooks.length" class="mb-4 text-sm text-zinc-600">
        {{ filter === 'removed' ? '回收站为空' : '没有匹配的书籍' }}
      </p>
      <div
        class="grid gap-3 pb-24 sm:gap-5"
        :class="
          compact && filter !== 'removed'
            ? 'grid-cols-2 min-[360px]:grid-cols-3 md:grid-cols-4 lg:grid-cols-5'
            : 'grid-cols-2 md:grid-cols-3'
        "
      >
        <div
          v-if="selected.size"
          class="safe-x safe-bottom fixed inset-x-0 bottom-0 z-20 flex justify-around border-t border-zinc-200 bg-white text-sm shadow-lg"
        >
          <button @click="selected.clear()">
            取消 · 已选 {{ selected.size }}
          </button>
          <button @click="selected = new Set(displayedBooks.map((b) => b.id))">
            全选
          </button>
          <button aria-label="批量标记已读" @click="batch('status')">
            已读
          </button>
          <button :disabled="transfer.running" @click="batch('backup')">
            导出
          </button>
          <button class="text-red-700" @click="batch('delete')">移除</button>
        </div>
        <button
          v-else-if="filter !== 'removed'"
          aria-label="添加书籍"
          class="add-book fixed z-10 size-14 rounded-full bg-violet-600 text-3xl text-white shadow-lg"
          @click="fileInput.click()"
        >
          ＋
        </button>
        <!-- Book cards -->
        <div
          v-for="book in displayedBooks"
          :key="book.id"
          class="group relative flex cursor-pointer flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-sm transition-shadow hover:shadow-md"
          :class="{ 'ring-2 ring-violet-600': selected.has(book.id) }"
          :aria-pressed="selected.size ? selected.has(book.id) : undefined"
          @pointerdown="startPress($event, book)"
          @pointermove="movePress"
          @pointerup="cancelPress"
          @pointercancel="cancelPress"
          @pointerleave="cancelPress"
          @contextmenu.prevent
          @dragstart.prevent
          @click="clickCard(book)"
          role="button"
          :tabindex="book.removedAt ? -1 : 0"
          :aria-label="'阅读 ' + book.title"
          @keydown.enter.self="activate(book)"
          @keydown.space.prevent.self="activate(book)"
        >
          <div class="relative aspect-[3/4] overflow-hidden bg-zinc-100">
            <img
              v-if="coverOf(book)"
              :src="coverOf(book)"
              class="h-full w-full object-cover"
              :alt="book.title + '封面'"
              loading="lazy"
              decoding="async"
            />
            <div
              v-else
              class="flex h-full w-full items-center justify-center bg-gradient-to-br from-violet-500 to-indigo-600 p-3 text-center"
            >
              <span class="line-clamp-5 text-sm font-semibold text-white">{{
                book.title
              }}</span>
            </div>
          </div>
          <button
            v-if="book.removedAt"
            class="rounded bg-white px-2 py-1 text-xs"
            @click.stop="emit('restore-book', book.id)"
          >
            恢复
          </button>
          <button
            v-if="book.removedAt"
            class="rounded bg-white px-2 py-1 text-xs text-red-700"
            @click.stop="emit('purge-book', book.id)"
          >
            清理文件
          </button>
          <div class="p-2">
            <p
              class="line-clamp-2 break-all text-sm font-medium"
              :title="book.title"
            >
              {{ book.title }}
            </p>
            <div class="mt-2 flex items-center gap-1 text-[11px] text-zinc-500">
              <div class="h-1 flex-1 overflow-hidden rounded-full bg-zinc-100">
                <div
                  class="h-full bg-violet-500"
                  :style="{ width: pct(book.id) + '%' }"
                ></div>
              </div>
              {{ stateOf(book) === 'finished' ? '已读' : pct(book.id) + '%' }}
            </div>
          </div>
          <span
            v-if="selected.size"
            class="absolute right-2 top-2 rounded-full bg-violet-600 px-2 text-white"
            >{{ selected.has(book.id) ? '✓' : '○' }}</span
          >
          <button
            v-else-if="!book.removedAt"
            class="absolute right-0 top-0 grid place-items-center"
            :aria-label="'管理 ' + book.title"
            @click.stop="showActions(book)"
          >
            <span class="rounded-full bg-black/50 px-1.5 text-white">⋯</span>
          </button>
        </div>
      </div>
    </div>
    <input
      ref="backupInput"
      type="file"
      accept=".zip"
      class="hidden"
      @change="onBackupChange"
    />
    <input
      ref="fileInput"
      type="file"
      accept=".epub,application/epub+zip"
      multiple
      class="hidden"
      @change="onChange"
    />
  </div>
</template>
