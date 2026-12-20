<script setup>
import {
  ref,
  reactive,
  onMounted,
  onBeforeUnmount,
  defineAsyncComponent
} from 'vue'
import LibraryView from './components/LibraryView.vue'
const ReaderView = defineAsyncComponent(
  () => import('./components/ReaderView.vue')
)
import SettingsModal from './components/SettingsModal.vue'
import ConfirmDialog from './components/ConfirmDialog.vue'
import {
  putBook,
  getBook,
  removeBook,
  restoreBook,
  listBooks,
  updateBookMeta,
  purgeBookFiles
} from './reader/db.js'
import { notify, notice, errorText } from './reader/feedback.js'
import { setReadingStatus } from './reader/storage.js'
import {
  loadAllProgress,
  loadWebDAVConfig,
  saveWebDAVConfig
} from './reader/storage.js'
import { syncAll, pushProgress } from './reader/sync.js'
import { testConnection } from './reader/webdav.js'
import { createWebDAVConnection } from './reader/webdav-connection.js'
import {
  onLaunchFiles,
  updateReady,
  applyUpdate,
  isNativeApp
} from './reader/pwa.js'

const books = ref([])
const progress = ref({})
const currentBook = ref(null)
const reader = ref(null)
const library = ref(null)
const apkUpdate = ref(null)
const apkDownloading = ref(false)
const showSettings = ref(false)
const removing = ref(null)
const purging = ref(null)
const lastRemoved = ref(null)
function forgetRemoved(id) {
  const batch = lastRemoved.value
  if (!batch?.ids.includes(id)) return
  const ids = batch.ids.filter((key) => key !== id)
  lastRemoved.value = ids.length ? { ids, title: `${ids.length} 本书` } : null
}
function requestRemoval(ids) {
  const items = books.value.filter((b) => ids.includes(b.id) && !b.removedAt)
  if (items.length)
    removing.value = {
      ids: items.map((b) => b.id),
      title:
        items.length === 1 ? `《${items[0].title}》` : `${items.length} 本书`
    }
}
const transfer = reactive({ running: false, message: '', failed: [] })
let importQueue = Promise.resolve()
let coverQueue = Promise.resolve()
function report(e) {
  notify(errorText(e))
}
async function safely(fn) {
  try {
    return await fn()
  } catch (e) {
    report(e)
  }
}

const webdav = reactive(loadWebDAVConfig())
const sync = reactive({ running: false, message: '', error: '' })
const connection = reactive({ status: 'unconfigured', error: '' })
const webdavConnection = createWebDAVConnection(connection, testConnection)

async function refreshLibrary() {
  books.value = await listBooks({ includeRemoved: true })
  progress.value = loadAllProgress()
}

async function extractAndStoreCover(id) {
  const record = await getBook(id)
  if (
    !record ||
    record.removedAt ||
    record.coverFailed ||
    (record.cover && record.thumbnailVersion === 1)
  )
    return record
  const { extractCover, thumbnailCover } = await import('./reader/cover.js')
  const original = record.cover || (await extractCover(record.blob))
  const cover = original ? await thumbnailCover(original) : null
  if (cover) {
    record.cover = cover
    record.coverMime = cover.type
    record.coverFailed = false
  } else {
    record.cover = undefined
    record.coverMime = ''
    record.coverFailed = true
  }
  record.thumbnailVersion = 1
  // Preserve any metadata changes made while extraction was running.
  const current = await getBook(id)
  if (current && !current.removedAt)
    await putBook({
      ...current,
      cover: record.cover,
      coverMime: record.coverMime,
      coverFailed: record.coverFailed,
      thumbnailVersion: 1,
      metadataUpdatedAt: Date.now()
    })
  return record
}

async function loadMissingCovers() {
  const metas = await listBooks()
  let changed = false
  for (const meta of metas) {
    if ((meta.cover && meta.thumbnailVersion === 1) || meta.coverFailed)
      continue
    await queueCover(meta.id)
    changed = true
  }
  if (changed) await refreshLibrary()
}

function queueCover(id) {
  const job = coverQueue.then(() => extractAndStoreCover(id))
  coverQueue = job.catch(report)
  return job
}
function webdavReady() {
  return !!webdav.url
}

async function checkWebDAV() {
  clearTimeout(progressTimer)
  sync.message = ''
  sync.error = ''
  if ((await webdavConnection.configure(webdav)) && webdav.autoSync) doSync()
}

async function recoverSync() {
  if (!sync.running && (await webdavConnection.recover())) await doSync()
}

onMounted(async () => {
  checkWebDAV()
  onLaunchFiles(handleUpload)
  await safely(refreshLibrary)
  loadMissingCovers().catch(report)
})

function handleUpload(files) {
  const batch = Array.isArray(files) ? files : [files]
  importQueue = importQueue.then(() => importFiles(batch)).catch(report)
  return importQueue
}
async function importFiles(files) {
  transfer.running = true
  transfer.failed = []
  let openedId
  try {
    const { importBook } = await import('./reader/import.js')
    for (const [index, file] of files.entries()) {
      transfer.message = `导入 ${index + 1}/${files.length}：${file.name}`
      try {
        const id = await importBook(file)
        openedId = id
        queueCover(id).then(refreshLibrary).catch(report)
      } catch (e) {
        transfer.failed.push({ file, message: errorText(e) })
      }
    }
    await refreshLibrary()
    transfer.message = `导入完成：成功 ${files.length - transfer.failed.length}，失败 ${transfer.failed.length}`
    if (files.length === 1 && openedId) await openBookById(openedId)
    if (webdavReady() && webdav.autoSync) doSync()
  } finally {
    transfer.running = false
  }
}
async function openBookById(id) {
  await safely(async () => {
    const record = await getBook(id)
    if (record && !record.removedAt) currentBook.value = record
  })
}
async function onDelete(mode) {
  const selection = removing.value
  removing.value = null
  await safely(async () => {
    await removeBook(selection.ids, mode)
    lastRemoved.value = selection
    await refreshLibrary()
    if (mode === 'sync' && webdavReady()) doSync()
  })
}
async function undoRemove() {
  await safely(async () => {
    await restoreBook(lastRemoved.value.ids)
    lastRemoved.value = null
    await refreshLibrary()
    if (webdavReady() && webdav.autoSync) doSync()
  })
}
async function restoreRemoved(id) {
  await safely(async () => {
    await restoreBook(id)
    forgetRemoved(id)
    await refreshLibrary()
    if (webdavReady() && webdav.autoSync) doSync()
  })
}
async function purgeRemoved() {
  await safely(async () => {
    await purgeBookFiles(purging.value.id)
    forgetRemoved(purging.value.id)
    purging.value = null
    await refreshLibrary()
  })
}
async function changeStatus(id, status) {
  if (setReadingStatus(id, status)) {
    await refreshLibrary()
    onProgress()
  }
}
async function backup(ids) {
  if (transfer.running) return
  transfer.running = true
  try {
    const { exportBackup, exportBooks, downloadBlob } =
      await import('./reader/backup.js')
    if (ids?.length) {
      transfer.message = `正在导出 ${ids.length} 本书…`
      const blob = await exportBooks(ids)
      await downloadBlob(blob, 'selected-books.zip')
      transfer.message = `已导出 ${ids.length} 本书`
      return
    }
    const blob = await exportBackup((m) => (transfer.message = m))
    await downloadBlob(
      blob,
      `anywhere-reader-${new Date().toISOString().slice(0, 10)}.zip`
    )
    transfer.message = '备份已导出（不包含 WebDAV 密码）'
  } catch (e) {
    transfer.message = ''
    report(e)
  } finally {
    transfer.running = false
  }
}
async function restoreBackup(file) {
  if (transfer.running) return
  transfer.running = true
  try {
    const { importBackup } = await import('./reader/backup.js')
    const count = await importBackup(file, (m) => (transfer.message = m))
    await refreshLibrary()
    loadMissingCovers().catch(report)
    transfer.message = `备份恢复完成：${count} 本书`
  } catch (e) {
    report(e)
  } finally {
    transfer.running = false
  }
}

function closeBook() {
  checkpointReaderProgress()
  flushProgress()
  currentBook.value = null
  safely(refreshLibrary)
}

// Update stored metadata once the reader has parsed the real title/author.
async function onMeta({ id, title, author }) {
  await safely(async () => {
    await updateBookMeta(id, (previous) => ({
      ...(title ? { title } : {}),
      ...(author ? { author } : {}),
      metadataUpdatedAt:
        (title && title !== previous.title) ||
        (author && author !== previous.author)
          ? Date.now()
          : previous.metadataUpdatedAt
    }))
    await refreshLibrary()
  })
}

let progressTimer = null
function onProgress() {
  if (connection.status !== 'online' || !webdav.autoSync) return
  clearTimeout(progressTimer)
  progressTimer = setTimeout(() => {
    flushProgress()
  }, 4000)
}

async function flushProgress() {
  clearTimeout(progressTimer)
  if (connection.status !== 'online' || !webdav.autoSync || sync.running) return
  sync.running = true
  sync.error = ''
  sync.message = '保存云端进度…'
  try {
    await pushProgress({ ...webdav })
    sync.message = '进度已同步'
  } catch (e) {
    sync.error = '进度同步失败：' + errorText(e)
    sync.message = ''
    notify(sync.error)
  } finally {
    sync.running = false
  }
}
function onStorage() {
  safely(refreshLibrary)
}
function checkpointReaderProgress() {
  reader.value?.checkpointProgress()
}
function onVisibility() {
  if (document.visibilityState !== 'hidden') return
  checkpointReaderProgress()
  flushProgress()
}
// Android Back: dismiss dialogs, then leave the reader; exit only from the shelf.
function onBack() {
  if (purging.value) purging.value = null
  else if (removing.value) removing.value = null
  else if (showSettings.value) showSettings.value = false
  else if (currentBook.value) {
    if (!reader.value?.back()) closeBook()
  } else return library.value?.back() ?? false
  return true
}
let removeBackHandler = null
onMounted(() => {
  if (isNativeApp) {
    const native = import('./reader/native.js')
    native
      .then(({ onBackButton }) => onBackButton(onBack))
      .then((remove) => (removeBackHandler = remove))
      .catch(report)
    native
      .then(({ findNativeUpdate }) => findNativeUpdate())
      .then((release) => (apkUpdate.value = release))
      .catch(() => {}) // An offline automatic check must not interrupt reading.
  }
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('pagehide', checkpointReaderProgress)
  window.addEventListener('storage', onStorage)
})
onBeforeUnmount(() => {
  removeBackHandler?.()
  clearTimeout(progressTimer)
  document.removeEventListener('visibilitychange', onVisibility)
  window.removeEventListener('pagehide', checkpointReaderProgress)
  window.removeEventListener('storage', onStorage)
})
async function doSync() {
  if (sync.running || connection.status !== 'online') return
  sync.running = true
  sync.error = ''
  sync.message = '开始同步…'
  try {
    const res = await syncAll(
      { ...webdav },
      { onStatus: (m) => (sync.message = m) }
    )
    await refreshLibrary()
    loadMissingCovers().catch(report)
    sync.message = `同步完成：上传 ${res.pushed}，下载 ${res.pulled}`
  } catch (e) {
    sync.error = '同步失败：' + errorText(e)
    notify(sync.error)
    sync.message = ''
  } finally {
    sync.running = false
  }
}

async function updateApp() {
  await flushProgress()
  await applyUpdate()
}
async function updateAndroid() {
  if (!apkUpdate.value || apkDownloading.value) return
  apkDownloading.value = true
  try {
    const { installNativeUpdate } = await import('./reader/native.js')
    const result = await installNativeUpdate(apkUpdate.value.tag)
    if (result.permissionRequired)
      notify(
        '允许此应用安装未知来源应用后，返回并再次点击「下载更新」。',
        'info'
      )
  } catch (e) {
    notify('更新 APK 失败：' + errorText(e))
  } finally {
    apkDownloading.value = false
  }
}
function saveSettings(cfg) {
  if (sync.running || !saveWebDAVConfig(cfg)) return
  const connectionChanged = ['url', 'username', 'password', 'baseDir'].some(
    (key) => webdav[key] !== cfg[key]
  )
  Object.assign(webdav, cfg)
  showSettings.value = false
  if (connectionChanged) checkWebDAV()
  else if (webdav.autoSync) doSync()
}
</script>

<template>
  <div class="h-full w-full">
    <ReaderView
      v-if="currentBook"
      ref="reader"
      :book="currentBook"
      @close="closeBook"
      @meta="onMeta"
      @progress="onProgress"
      :sync="sync"
      :connection="connection"
      @sync="doSync"
      @recover-sync="recoverSync"
    />
    <LibraryView
      v-else
      ref="library"
      :books="books"
      :progress="progress"
      :webdav-configured="webdavReady()"
      :sync="sync"
      :connection="connection"
      :transfer="transfer"
      @backup="backup"
      @restore="restoreBackup"
      @status="changeStatus"
      @restore-book="restoreRemoved"
      @purge-book="(id) => (purging = books.find((b) => b.id === id))"
      @retry-import="handleUpload(transfer.failed.map((f) => f.file))"
      @file="handleUpload"
      @open="openBookById"
      @delete="requestRemoval"
      @sync="doSync"
      @recover-sync="recoverSync"
      @settings="showSettings = true"
    />

    <SettingsModal
      v-if="showSettings"
      :config="webdav"
      :sync-running="sync.running"
      @save="saveSettings"
      @close="showSettings = false"
    />

    <ConfirmDialog
      v-if="removing"
      :title="'移除' + removing.title"
      message="书籍会保留在回收站，可随时恢复。"
      :actions="[
        { value: 'local', label: '仅从此设备移除' },
        ...(webdavReady()
          ? [{ value: 'sync', label: '同步移除（所有设备）', danger: true }]
          : [])
      ]"
      @choose="onDelete"
      @close="removing = null"
    />
    <ConfirmDialog
      v-if="purging"
      :title="'永久清理《' + purging.title + '》'"
      message="将删除此设备上的书籍文件以释放空间，无法从回收站撤销。请先导出备份；清理后可重新导入 EPUB。云端文件不受影响。"
      :actions="[{ value: 'purge', label: '永久清理本地文件', danger: true }]"
      @choose="purgeRemoved"
      @close="purging = null"
    />
    <div
      v-if="notice || lastRemoved"
      role="status"
      class="fixed bottom-12 left-1/2 z-50 w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 rounded-xl bg-zinc-900 p-3 text-sm text-white shadow-xl"
    >
      <div v-if="notice" class="flex items-center gap-3">
        <span class="flex-1">{{ notice.message }}</span><button
          class="shrink-0 underline"
          @click="notice = null"
        >
          关闭
        </button>
      </div>
      <div v-else class="flex items-center gap-3">
        <span class="flex-1">已移除{{ lastRemoved.title }}</span
        ><button class="underline" @click="undoRemove">撤销</button
        ><button aria-label="关闭提示" @click="lastRemoved = null">✕</button>
      </div>
    </div>

    <div
      v-if="apkUpdate && !currentBook"
      role="status"
      class="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 whitespace-nowrap rounded-full bg-zinc-900 px-4 py-2 text-sm text-white shadow-lg"
    >
      <span>新版本 {{ apkUpdate.version }}</span>
      <button
        class="rounded-full bg-violet-500 px-3 py-1 font-medium disabled:opacity-50"
        :disabled="apkDownloading"
        @click="updateAndroid"
      >
        {{ apkDownloading ? '下载中…' : '下载更新' }}
      </button>
      <button
        class="text-zinc-400 disabled:opacity-50"
        aria-label="稍后更新"
        :disabled="apkDownloading"
        @click="apkUpdate = null"
      >
        ✕
      </button>
    </div>
    <div
      v-if="updateReady"
      class="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-full bg-zinc-900 px-4 py-2 text-sm text-white shadow-lg"
    >
      <span>有新版本可用</span>
      <button
        class="rounded-full bg-violet-500 px-3 py-1 font-medium"
        @click="updateApp"
      >
        刷新
      </button>
      <button class="text-zinc-400" title="稍后" @click="updateReady = false">
        ✕
      </button>
    </div>
  </div>
</template>
