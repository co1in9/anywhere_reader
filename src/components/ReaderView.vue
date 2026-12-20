<script>
import { Capacitor, registerPlugin } from '@capacitor/core'

const volumeKeys =
  Capacitor.getPlatform() === 'android' &&
  Capacitor.isPluginAvailable('VolumeKeys')
    ? registerPlugin('VolumeKeys')
    : null
</script>

<script setup>
import {
  ref,
  reactive,
  shallowRef,
  onMounted,
  onBeforeUnmount,
  watch,
  computed,
  nextTick
} from 'vue'
import ePub from 'epubjs'
import ConfirmDialog from './ConfirmDialog.vue'
import OfflineSyncButton from './OfflineSyncButton.vue'
import { getLocations, putLocations } from '../reader/db.js'
import { notify, errorText, pulse } from '../reader/feedback.js'
import { THEMES, THEME_KEYS } from '../reader/themes.js'
import {
  FONTS,
  FONT_KEYS,
  getFont,
  fontFaceCss,
  ensureFontLoaded
} from '../reader/fonts.js'
import {
  loadPrefs,
  savePrefs,
  loadProgress,
  saveProgress,
  loadBookmarks,
  saveBookmarks
} from '../reader/storage.js'

const props = defineProps({
  // A library record: { id, name, title, author, blob }
  book: { type: Object, required: true },
  connection: { type: Object, required: true },
  sync: {
    type: Object,
    default: () => ({ running: false, error: '', message: '' })
  }
})
const emit = defineEmits(['close', 'meta', 'progress', 'sync', 'recover-sync'])

const viewer = ref(null)
const book = shallowRef(null)
const rendition = shallowRef(null)

const bookKey = computed(() => props.book.id)

const meta = reactive({
  title: props.book.title || props.book.name,
  author: props.book.author || ''
})
const toc = ref([])
const media = window.matchMedia(
  '(max-width: 639px), (pointer: coarse) and (max-width: 1024px)'
)
const mobile = ref(media.matches)
const tocOpen = ref(!mobile.value)
const toolbarVisible = ref(!mobile.value)
const tab = ref('目录')
const tabs = ['目录', '书签', '搜索']
const expanded = ref(false)
const bookmarkOpen = computed(() => tab.value === '书签')
const searchOpen = computed(() => tab.value === '搜索')
const resultsEl = ref(null)
const lastQuery = ref('')
function highlight(text) {
  const start = text.toLowerCase().indexOf(lastQuery.value.toLowerCase())
  if (start < 0) return [text]
  const end = start + lastQuery.value.length
  return [text.slice(0, start), text.slice(start, end), text.slice(end)]
}
const collapsed = ref(new Set())
const hiddenRows = computed(() => {
  const hidden = new Set()
  let depth = Infinity
  toc.value.forEach((item, i) => {
    if (item.depth > depth) hidden.add(i)
    else depth = collapsed.value.has(i) ? item.depth : Infinity
  })
  return hidden
})
function locate() {
  collapsed.value.clear()
  nextTick(scrollActiveIntoView)
}
const bookmarks = ref(loadBookmarks(props.book.id))
const jumpBack = ref('')
const externalLink = ref('')

const searchQuery = ref('')
const searchResults = ref([])
const searching = ref(false)
let session = 0
let searchSession = 0
let touchStart = null
let lastSwipeAt = 0
const savedState = ref('等待保存')
let lastSavedCfi = ''
let reflowQueue = Promise.resolve()
const INDEX_VERSION = 'epubjs-0.3.93-1650-v1'

function onViewport(e) {
  mobile.value = e.matches
  closePanels()
  tocOpen.value = !e.matches
}
function addBookmark() {
  const cfi = rendition.value?.currentLocation()?.start?.cfi
  if (!cfi || bookmarks.value.some((b) => b.cfi === cfi)) return
  const entries = [
    ...bookmarks.value,
    {
      cfi,
      label: currentChapter.value || '书签',
      percentage: progress.value,
      addedAt: Date.now()
    }
  ]
  if (saveBookmarks(bookKey.value, entries)) {
    bookmarks.value = entries
    pulse()
  }
}
function removeBookmark(cfi) {
  const entries = bookmarks.value.filter((b) => b.cfi !== cfi)
  if (saveBookmarks(bookKey.value, entries)) bookmarks.value = entries
}
async function searchBook() {
  const query = searchQuery.value.trim()
  const b = book.value
  const token = ++searchSession
  lastQuery.value = query
  if (resultsEl.value) resultsEl.value.scrollTop = 0
  searchResults.value = []
  if (!query || !b) return
  searching.value = true
  try {
    for (const section of b.spine.spineItems) {
      if (token !== searchSession || b !== book.value) return
      // Release each search document, without unloading an active rendered section.
      const wasLoaded = !!section.document
      await section.load(b.load.bind(b))
      if (token !== searchSession || b !== book.value) return
      searchResults.value.push(
        ...section.find(query).slice(0, 100 - searchResults.value.length)
      )
      if (!wasLoaded) section.unload()
      if (searchResults.value.length >= 100) break
      await nextFrame()
    }
  } catch (e) {
    if (token === searchSession) notify('搜索失败：' + errorText(e))
  } finally {
    if (token === searchSession) searching.value = false
  }
}
function onTouchStart(e) {
  if (e.touches?.length === 1)
    touchStart = {
      x: e.touches[0].clientX,
      y: e.touches[0].clientY,
      time: Date.now()
    }
  else touchStart = null
}
function onTouchEnd(e) {
  const end = e.changedTouches?.[0]
  const start = touchStart
  touchStart = null
  if (
    !start ||
    !end ||
    Date.now() - start.time > 600 ||
    e.view?.getSelection?.()?.toString()
  )
    return
  const dx = end.clientX - start.x
  const dy = end.clientY - start.y
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.8) {
    turn(dx < 0 !== (prefs.gesture === 'left'))
    lastSwipeAt = Date.now()
  } else if (
    e.target === viewer.value?.parentElement &&
    Math.hypot(dx, dy) < 10 &&
    e.cancelable
  ) {
    // At the viewport edge WebView may omit the compatibility click.
    e.preventDefault()
    tapPage(end.clientX)
  }
}
function turn(forward) {
  if (mobile.value) toolbarVisible.value = false
  forward ? next() : prev()
}
function onContentClick(e) {
  if (Date.now() - lastSwipeAt < 400) return
  if (settingsOpen.value || (tocOpen.value && mobile.value)) return
  if (
    e.target.closest?.('a,button,input,textarea,select') ||
    e.view?.getSelection?.()?.toString()
  )
    return
  // A chapter iframe spans many pages. Convert its local coordinates to the visible page.
  const x =
    e.clientX +
    (e.target.ownerDocument.defaultView?.frameElement?.getBoundingClientRect()
      .left ?? 0)
  tapPage(x)
}
function tapPage(x) {
  const rect = viewer.value.parentElement.getBoundingClientRect()
  const fraction = (x - rect.left) / rect.width
  if ((fraction >= 0.3 && fraction <= 0.7) || prefs.gesture === 'swipe')
    toolbarVisible.value = !toolbarVisible.value
  else
    turn(
      prefs.gesture === 'single' ||
        fraction > 0.7 !== (prefs.gesture === 'left')
    )
}
function openPanel(name) {
  tab.value = name
  tocOpen.value = true
  if (name === '目录') locate()
}
function closePanels() {
  tocOpen.value = false
  tab.value = '目录'
  expanded.value = false
}
async function returnToPosition() {
  const cfi = jumpBack.value
  jumpBack.value = ''
  try {
    await rendition.value.display(cfi)
  } catch (e) {
    notify(errorText(e))
  }
}
function openExternal() {
  window.open(externalLink.value, '_blank', 'noopener,noreferrer')
  externalLink.value = ''
}
const watchedDocuments = new WeakSet()
function watchExternalLinks(doc) {
  if (watchedDocuments.has(doc)) return
  watchedDocuments.add(doc)
  doc.addEventListener(
    'click',
    (event) => {
      const anchor = event.target.closest?.('a[href]')
      if (!anchor) return
      const href = anchor.getAttribute('href')
      if (/^(https?:|mailto:)/i.test(href)) {
        event.preventDefault()
        event.stopImmediatePropagation()
        externalLink.value = href
      }
    },
    true
  )
}
function isolateContent(doc) {
  const head = doc?.head || doc?.querySelector('head')
  if (!head) return
  const policy = doc.createElement('meta')
  policy.setAttribute('http-equiv', 'Content-Security-Policy')
  policy.setAttribute(
    'content',
    "default-src 'none'; img-src 'self' blob: data:; style-src 'self' blob: data: 'unsafe-inline'; font-src 'self' blob: data:; media-src blob: data:; script-src 'none'; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"
  )
  head.prepend(policy)
}

const settingsOpen = ref(false)
let dragY = 0
function endDrag(e) {
  const dy = e.changedTouches[0].clientY - dragY
  if (dy > 50) back()
  else if (dy < -50 && !settingsOpen.value) expanded.value = true
}
function setSpacing(key, value) {
  prefs[key] = Number(value)
  persistPrefs()
  // Horizontal inset resizes the viewer; ResizeObserver handles that reflow.
  if (key === 'paragraph') reflow(applyContentCss)
}
const loading = ref(true)
const errorMsg = ref('')

const progress = ref(0) // 0..100
const preview = ref(null)
const previewChapter = computed(() => {
  if (preview.value === null || !locationsReady.value) return ''
  const cfi = book.value.locations.cfiFromPercentage(preview.value / 100)
  return findChapter(book.value.spine.get(cfi)?.href)
})
function jumpToPercentage(value) {
  preview.value = null
  goTo(book.value.locations.cfiFromPercentage(Number(value) / 100))
}
const currentChapter = ref('')
const currentHref = ref('')
const tocEl = ref(null)
const tocItemEls = ref([])
const locationsReady = ref(false)

const prefs = reactive(loadPrefs())
const theme = computed(() => THEMES[prefs.theme] || THEMES.light)

const LAYOUTS = [
  { key: 'single', label: '单页' },
  { key: 'double', label: '双页' }
]

// epub.js spreads pages only when the viewport is wide enough, so '双页' maps to
// 'auto' rather than 'always'.
function spreadMode() {
  return prefs.layout === 'single' ? 'none' : 'auto'
}

function persistPrefs() {
  savePrefs({ ...prefs })
}

function registerThemes() {
  const r = rendition.value
  if (!r) return
  for (const key of THEME_KEYS) {
    r.themes.register(key, {
      body: {
        ...THEMES[key].content.body
      },
      a: THEMES[key].content.a,
      '::selection': { background: 'rgba(124,58,237,0.25)' }
    })
  }
}

// The book's own stylesheet usually sets font-family and line-height on inner
// elements, so both are forced with a stylesheet injected into the epub.js
// iframe (which also carries the @font-face rules for bundled fonts).
function contentCss() {
  const rules = [
    'html, body { touch-action: pan-y !important; }',
    ...(prefs.paragraph
      ? [`body p { margin-block: ${prefs.paragraph}em !important; }`]
      : []),
    `body, body p, body div, body li, body blockquote { line-height: ${prefs.lineHeight} !important; }`
  ]
  if (prefs.font !== 'system') {
    rules.unshift(
      fontFaceCss(prefs.font),
      `body, body * { font-family: ${getFont(prefs.font).family} !important; }`
    )
  }
  return rules.join('\n')
}

function applyContentCssTo(contents) {
  const doc = contents?.document
  if (!doc?.head) return
  watchExternalLinks(doc)
  let style = doc.getElementById(CONTENT_STYLE_ID)
  if (!style) {
    style = doc.createElement('style')
    style.id = CONTENT_STYLE_ID
    doc.head.appendChild(style)
  }
  style.textContent = contentCss()
}

function applyContentCss() {
  for (const contents of rendition.value?.getContents() || []) {
    applyContentCssTo(contents)
  }
}

function applyTheme() {
  const r = rendition.value
  if (!r) return
  r.themes.select(prefs.theme)
  r.themes.fontSize(`${prefs.fontSize}%`)
  persistPrefs()
}

function nextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

// Re-laying out the views drops the current position. The iframes reflow
// asynchronously after the new styles are applied, so the location is restored
// once the layout has settled — twice, since displaying itself triggers another
// reflow.
function reflow(mutate) {
  const r = rendition.value
  const token = session
  const task = reflowQueue
    .catch(() => {})
    .then(async () => {
      if (!r || r !== rendition.value || token !== session) return
      const cfi = r.currentLocation()?.start?.cfi
      mutate(r)
      if (!cfi) return
      await nextFrame()
      if (token !== session) return
      await r.display(cfi)
    })
    .catch((e) => {
      if (token === session) notify('排版调整失败：' + errorText(e))
    })
  reflowQueue = task
  return task
}

async function setLayout(key) {
  if (prefs.layout === key) return
  prefs.layout = key
  persistPrefs()
  await reflow((r) => r.spread(spreadMode()))
}

function setTheme(key) {
  prefs.theme = key
  applyTheme()
}

async function setFont(key) {
  prefs.font = key
  persistPrefs()
  await ensureFontLoaded(key)
  if (prefs.font === key)
    await reflow(() => {
      applyTheme()
      applyContentCss()
    })
}

function changeFont(delta) {
  prefs.fontSize = Math.min(200, Math.max(60, prefs.fontSize + delta))
  reflow(applyTheme)
}

async function changeLineHeight(delta) {
  const next = Math.min(
    2.6,
    Math.max(1.1, Math.round((prefs.lineHeight + delta) * 10) / 10)
  )
  if (next === prefs.lineHeight) return
  prefs.lineHeight = next
  persistPrefs()
  await reflow(applyContentCss)
}

function flattenToc(items, depth = 0, out = []) {
  for (const item of items) {
    out.push({ label: item.label.trim(), href: item.href, depth })
    if (item.subitems && item.subitems.length) {
      flattenToc(item.subitems, depth + 1, out)
    }
  }
  return out
}

async function goTo(href) {
  try {
    const r = rendition.value
    if (!r) return
    const original = r.currentLocation()?.start?.cfi
    await r.display(href)
    jumpBack.value = original || ''
    if (mobile.value) {
      closePanels()
      toolbarVisible.value = false
    }
  } catch (e) {
    notify('跳转失败：' + errorText(e))
  }
}

function next(event) {
  if (event?.type === 'click' && Date.now() - lastSwipeAt < 400) return
  rendition.value?.next()?.catch((e) => notify('翻页失败：' + errorText(e)))
}
function prev(event) {
  if (event?.type === 'click' && Date.now() - lastSwipeAt < 400) return
  rendition.value?.prev()?.catch((e) => notify('翻页失败：' + errorText(e)))
}

const volumeKeyListenerReady = ref(false)
let volumeKeyListener
let readerClosing = false
const volumeKeysEnabled = computed(
  () =>
    volumeKeyListenerReady.value &&
    !!rendition.value &&
    !loading.value &&
    !errorMsg.value &&
    !externalLink.value &&
    !settingsOpen.value &&
    !bookmarkOpen.value &&
    !searchOpen.value &&
    !(tocOpen.value && mobile.value)
)

watch(
  volumeKeysEnabled,
  (enabled) => volumeKeys.setEnabled({ enabled }).catch(console.error),
  { flush: 'sync' }
)

async function listenForVolumeKeys() {
  if (!volumeKeys) return
  const listener = await volumeKeys.addListener('pageTurn', ({ direction }) => {
    if (!volumeKeysEnabled.value) return
    if (direction === 'prev') prev()
    else if (direction === 'next') next()
  })
  if (readerClosing) {
    await listener.remove()
    return
  }
  volumeKeyListener = listener
  volumeKeyListenerReady.value = true
}

// Android Back: close the topmost overlay; returns false when nothing was open.
function back() {
  if (externalLink.value) externalLink.value = ''
  else if (settingsOpen.value) settingsOpen.value = false
  else if (bookmarkOpen.value || searchOpen.value) closePanels()
  else if (tocOpen.value && mobile.value) closePanels()
  else return false
  return true
}
defineExpose({ back, checkpointProgress })

function onKeydown(e) {
  if (e.key === 'Escape') {
    if (!back()) closePanels()
    toolbarVisible.value = true
    return
  }
  if (
    e.target?.closest?.('input,textarea,select,[contenteditable]') ||
    e.altKey ||
    e.ctrlKey ||
    e.metaKey ||
    settingsOpen.value
  )
    return
  if (e.key === 'ArrowRight') next()
  else if (e.key === 'ArrowLeft') prev()
}

let resizeObserver = null
let resizeFrame = null
const CONTENT_STYLE_ID = 'anywhere-reader-content'

async function setup() {
  loading.value = true
  errorMsg.value = ''
  currentHref.value = ''
  currentChapter.value = ''
  locationsReady.value = false
  toc.value = []
  const token = ++session
  const id = props.book.id
  const alive = () => token === session
  bookmarks.value = loadBookmarks(id)
  progress.value = loadProgress(id)?.percentage || 0
  try {
    const buffer = await props.book.blob.arrayBuffer()
    if (!alive()) return
    const b = ePub(buffer)
    b.spine.hooks.content.register(isolateContent)
    book.value = b

    const r = b.renderTo(viewer.value, {
      width: '100%',
      height: '100%',
      flow: 'paginated',
      spread: spreadMode(),
      allowScriptedContent: false,
      allowPopups: false
    })
    rendition.value = r

    registerThemes()
    r.hooks.content.register(applyContentCssTo)
    ensureFontLoaded(prefs.font)
      .then(() => {
        if (alive()) applyContentCss()
      })
      .catch((e) => {
        if (alive()) notify(errorText(e))
      })

    const saved = loadProgress(bookKey.value)
    lastSavedCfi = saved?.cfi || ''
    try {
      await r.display(saved?.cfi || undefined)
    } catch (e) {
      if (!saved?.cfi) throw e
      await r.display()
      notify('原阅读位置已失效，已返回书籍开头。', 'info')
    }
    if (!alive()) return
    applyTheme()
    loading.value = false

    // Metadata
    b.loaded.metadata
      .then((m) => {
        if (!alive()) return
        if (m?.title) meta.title = m.title
        if (m?.creator) meta.author = m.creator
        emit('meta', { id, title: m?.title, author: m?.creator })
      })
      .catch((e) => {
        if (alive()) notify('书籍信息读取失败：' + errorText(e))
      })

    // Table of contents
    b.loaded.navigation
      .then((nav) => {
        if (!alive()) return
        tocItemEls.value = []
        toc.value = flattenToc(nav.toc || [])
        currentHref.value = r.currentLocation()?.start?.href || ''
        currentChapter.value = findChapter(currentHref.value)
      })
      .catch((e) => {
        if (alive()) notify('目录读取失败：' + errorText(e))
      })

    // Generate locations for progress reporting (async, non-blocking)
    b.ready
      .then(async () => {
        const cached = await getLocations(id)
        if (!alive()) return
        if (cached?.version === INDEX_VERSION) b.locations.load(cached.data)
        else {
          await b.locations.generate(1650)
          if (!alive()) return
          await putLocations(id, {
            version: INDEX_VERSION,
            data: b.locations.save()
          })
        }
      })
      .then(() => {
        if (!alive()) return
        locationsReady.value = true
        const loc = r.currentLocation()
        updateProgress(loc)
        if (loc?.start?.cfi) persistProgress(id, loc.start.cfi)
      })
      .catch((e) => {
        if (alive()) notify('阅读索引生成失败：' + errorText(e))
      })

    r.on('relocated', (location) => {
      if (!alive()) return
      updateProgress(location)
      persistProgress(id, location.start.cfi)
      currentHref.value = location.start.href || ''
      const chap = findChapter(location.start.href)
      if (chap) currentChapter.value = chap
    })

    // Forward keyboard events from inside the epub iframe
    r.on('keydown', onKeydown)
    r.on('touchstart', onTouchStart)
    r.on('touchend', onTouchEnd)
    r.on('click', onContentClick)

    resizeObserver = new ResizeObserver(() => {
      cancelAnimationFrame(resizeFrame)
      resizeFrame = requestAnimationFrame(() => {
        if (alive()) reflow((view) => view.resize())
      })
    })
    resizeObserver.observe(viewer.value)
  } catch (e) {
    if (!alive()) return
    console.error(e)
    errorMsg.value = '无法打开该 EPUB 文件，请确认文件未损坏。'
    loading.value = false
  }
}

function updateProgress(location) {
  const b = book.value
  if (!b || !location || !location.start) return
  if (locationsReady.value && b.locations.length()) {
    const pct = b.locations.percentageFromCfi(location.start.cfi)
    progress.value = Math.round((pct || 0) * 100)
  }
}

function persistProgress(id, cfi) {
  const percentage = progress.value
  const savedEntry = saveProgress(id, { cfi, percentage })
  savedState.value = savedEntry ? '本地已保存' : '本地保存失败'
  if (savedEntry) {
    lastSavedCfi = cfi
    emit('progress', { id, cfi, percentage })
  }
}

function checkpointProgress() {
  const r = rendition.value
  if (loading.value || errorMsg.value || !r) return
  let location
  try {
    // epub.js defers `relocated` to an animation frame that may never run on exit.
    location = r.currentLocation()
  } catch (e) {
    console.warn('无法读取当前阅读位置', e)
    return
  }
  const cfi = location?.start?.cfi
  // Cloud sync can update storage while this reader is still on an old page.
  if (!cfi || cfi === lastSavedCfi) return
  // epub.js can locate a fixed-layout page before it reveals the iframe.
  const shown = r
    .getContents()
    .some(
      (contents) =>
        contents.sectionIndex === location.start.index &&
        contents.document.defaultView?.frameElement?.style.visibility ===
          'visible'
    )
  if (!shown) return
  const id = bookKey.value
  updateProgress(location)
  const saved = loadProgress(id)
  if (saved?.cfi === cfi && saved.percentage === progress.value) {
    lastSavedCfi = cfi
    return
  }
  persistProgress(id, cfi)
}

function tocIndexOf(href) {
  if (!href) return -1
  const base = href.split('#')[0]
  return toc.value.findIndex((t) => {
    const tBase = (t.href || '').split('#')[0]
    return (
      tBase && (tBase === base || base.endsWith(tBase) || tBase.endsWith(base))
    )
  })
}

function findChapter(href) {
  const i = tocIndexOf(href)
  return i >= 0 ? toc.value[i].label : ''
}

const activeIndex = computed(() => tocIndexOf(currentHref.value))

// Scroll the sidebar itself rather than using scrollIntoView, which would also
// scroll ancestor containers.
function scrollActiveIntoView() {
  const container = tocEl.value
  const el = tocItemEls.value[activeIndex.value]
  if (!container || !el) return
  const target = el.offsetTop - container.clientHeight / 2 + el.offsetHeight / 2
  const max = Math.max(0, container.scrollHeight - container.clientHeight)
  container.scrollTop = Math.max(0, Math.min(target, max))
}

watch([activeIndex, tocOpen], () => {
  if (tocOpen.value && tab.value === '目录') nextTick(scrollActiveIntoView)
})

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  media.addEventListener('change', onViewport)
  listenForVolumeKeys().catch(console.error)
  nextTick(setup)
})

onBeforeUnmount(() => {
  readerClosing = true
  volumeKeyListenerReady.value = false
  volumeKeyListener?.remove().catch(console.error)
  session++
  searchSession++
  cancelAnimationFrame(resizeFrame)
  window.removeEventListener('keydown', onKeydown)
  media.removeEventListener('change', onViewport)
  if (resizeObserver) resizeObserver.disconnect()
  try {
    rendition.value?.destroy()
    book.value?.destroy()
  } catch {
    /* ignore */
  }
})

watch(
  () => props.book.id,
  () => {
    loading.value = true
    session++
    searchSession++
    resizeObserver?.disconnect()
    cancelAnimationFrame(resizeFrame)
    try {
      rendition.value?.destroy()
      book.value?.destroy()
    } catch {
      /* ignore */
    }
    nextTick(setup)
  }
)
</script>

<template>
  <div
    class="safe-x reader-immersive relative flex h-full flex-col"
    :class="[
      theme.app,
      prefs.theme === 'eink' ? 'eink-mode' : '',
      mobile ? 'mobile-reader' : ''
    ]"
  >
    <ConfirmDialog
      v-if="externalLink"
      title="打开书中的外部链接？"
      :message="externalLink"
      :actions="[{ value: 'open', label: '在新窗口打开' }]"
      @close="externalLink = ''"
      @choose="openExternal"
    />
    <header
      v-show="toolbarVisible"
      class="reader-header safe-x flex items-center gap-2 border-b py-1"
      :class="[theme.border, theme.surface]"
    >
      <button
        title="关闭书籍"
        aria-label="返回书架"
        class="text-3xl"
        @click="emit('close')"
      >
        ‹
      </button>
      <button
        v-if="!mobile"
        @click="tocOpen && tab === '目录' ? closePanels() : openPanel('目录')"
      >
        目录
      </button>
      <div class="min-w-0 flex-1">
        <p class="truncate text-sm font-semibold">{{ meta.title }}</p>
        <p class="truncate text-xs" :class="theme.muted">
          {{ currentChapter }}
        </p>
      </div>
      <div
        role="status"
        class="flex items-center gap-1 pr-2 text-[11px]"
        :class="theme.muted"
      >
        <span :class="{ 'sr-only': mobile && savedState === '本地已保存' }">{{
          savedState
        }}</span>
        <OfflineSyncButton
          :connection="connection"
          :busy="sync.running"
          @recover="emit('recover-sync')"
        />
        <button
          v-if="connection.status === 'online' && sync.error"
          class="text-red-500"
          :title="sync.error"
          :disabled="sync.running"
          @click="emit('sync')"
        >
          同步重试
        </button>
      </div>
    </header>
    <template v-if="settingsOpen">
      <button
        aria-label="收起设置"
        class="fixed inset-0 z-40 bg-black/10"
        @click="settingsOpen = false"
      ></button>
      <section
        role="dialog"
        aria-label="排版设置"
        class="reader-sheet fixed z-50 overflow-auto overscroll-contain border px-4 pb-4 shadow-xl"
        :class="[theme.border, theme.surface]"
      >
        <div
          class="sticky top-0 z-10 flex items-center justify-between touch-none"
          :class="theme.surface"
          @touchstart="dragY = $event.touches[0].clientY"
          @touchend="endDrag"
        >
          <strong>阅读设置</strong
          ><span class="h-1 w-10 rounded-full bg-current opacity-30"></span>
          <button aria-label="关闭阅读设置" @click="settingsOpen = false">
            完成
          </button>
        </div>
        <p
          class="mb-2 text-xs font-semibold uppercase tracking-wide"
          :class="theme.muted"
        >
          字号
        </p>
        <div class="mb-4 flex items-center gap-2">
          <button
            class="flex-1 rounded-lg border py-1.5 text-lg transition-colors"
            :class="[theme.border, theme.hover]"
            @click="changeFont(-10)"
          >
            A−
          </button>
          <span class="w-14 text-center text-sm tabular-nums"
            >{{ prefs.fontSize }}%</span
          >
          <button
            class="flex-1 rounded-lg border py-1.5 text-lg transition-colors"
            :class="[theme.border, theme.hover]"
            @click="changeFont(10)"
          >
            A+
          </button>
        </div>

        <p
          class="mb-2 text-xs font-semibold uppercase tracking-wide"
          :class="theme.muted"
        >
          行距
        </p>
        <div class="mb-4 flex items-center gap-2">
          <button
            class="flex-1 rounded-lg border py-1.5 text-lg transition-colors"
            :class="[theme.border, theme.hover]"
            @click="changeLineHeight(-0.1)"
          >
            −
          </button>
          <span class="w-14 text-center text-sm tabular-nums">{{
            prefs.lineHeight.toFixed(1)
          }}</span>
          <button
            class="flex-1 rounded-lg border py-1.5 text-lg transition-colors"
            :class="[theme.border, theme.hover]"
            @click="changeLineHeight(0.1)"
          >
            +
          </button>
        </div>
        <p
          class="mb-2 text-xs font-semibold uppercase tracking-wide"
          :class="theme.muted"
        >
          主题
        </p>
        <div class="mb-4 flex gap-2">
          <button
            v-for="key in THEME_KEYS"
            :key="key"
            class="flex-1 whitespace-nowrap rounded-lg border px-1 py-1.5 text-sm transition-colors"
            :class="
              prefs.theme === key
                ? 'border-violet-500 ' + theme.active
                : theme.border + ' ' + theme.hover
            "
            @click="setTheme(key)"
          >
            {{ THEMES[key].label }}
          </button>
        </div>

        <p
          class="mb-2 text-xs font-semibold uppercase tracking-wide"
          :class="theme.muted"
        >
          字体
        </p>
        <div class="mb-4 grid grid-cols-2 gap-2">
          <button
            v-for="key in FONT_KEYS"
            :key="key"
            class="rounded-lg border px-2 py-1.5 text-sm transition-colors"
            :class="
              prefs.font === key
                ? 'border-violet-500 ' + theme.active
                : theme.border + ' ' + theme.hover
            "
            :style="{ fontFamily: FONTS[key].family }"
            @click="setFont(key)"
          >
            {{ FONTS[key].label }}
          </button>
        </div>

        <p
          class="mb-2 text-xs font-semibold uppercase tracking-wide"
          :class="theme.muted"
        >
          布局
        </p>
        <div class="mb-4 flex gap-2">
          <button
            v-for="item in LAYOUTS"
            :key="item.key"
            class="flex-1 rounded-lg border px-2 py-1.5 text-sm transition-colors"
            :class="
              prefs.layout === item.key
                ? 'border-violet-500 ' + theme.active
                : theme.border + ' ' + theme.hover
            "
            @click="setLayout(item.key)"
          >
            {{ item.label }}
          </button>
        </div>

        <label class="flex items-center justify-between text-sm"
          >翻页模式
          <select
            v-model="prefs.gesture"
            aria-label="翻页模式"
            :class="theme.surface"
            @change="persistPrefs"
          >
            <option value="classic">经典 · 右侧下一页</option>
            <option value="single">单手 · 两侧下一页</option>
            <option value="left">左手 · 左侧下一页</option>
            <option value="swipe">仅滑动翻页</option>
          </select>
        </label>
        <label class="mt-4 flex items-center gap-3 text-sm"
          >页边距<input
            class="min-w-0 flex-1"
            type="range"
            min="0"
            max="40"
            step="2"
            :value="prefs.margin"
            @change="setSpacing('margin', $event.target.value)"
          />{{ prefs.margin }}px</label
        >
        <label class="mt-2 flex items-center gap-3 text-sm"
          >段间距<input
            class="min-w-0 flex-1"
            type="range"
            min="0"
            max="2"
            step="0.1"
            :value="prefs.paragraph"
            @change="setSpacing('paragraph', $event.target.value)"
          />{{ prefs.paragraph ? prefs.paragraph + 'em' : '原书' }}</label
        >
      </section>
    </template>
    <div class="relative flex min-h-0 flex-1">
      <button
        v-if="mobile && tocOpen"
        class="fixed inset-0 z-40 bg-black/30"
        aria-label="收起导航"
        @click="closePanels"
      ></button>
      <aside
        v-show="tocOpen"
        class="flex min-h-0 w-64 shrink-0 flex-col border-r"
        :class="[
          theme.border,
          theme.surface,
          { 'reader-sheet fixed z-50': mobile, expanded: expanded }
        ]"
      >
        <div
          v-if="mobile"
          class="flex h-7 shrink-0 touch-none items-center justify-center"
          @touchstart="dragY = $event.touches[0].clientY"
          @touchend="endDrag"
        >
          <span class="h-1 w-10 rounded-full bg-current opacity-30"></span>
        </div>
        <div class="flex shrink-0 items-center gap-1 p-1 text-sm">
          <button
            v-for="name in tabs"
            :key="name"
            class="flex-1 rounded-lg"
            :class="tab === name ? theme.active : theme.hover"
            :aria-label="'切换至' + name"
            :aria-pressed="tab === name"
            @click="openPanel(name)"
          >
            {{ name }}
          </button>
          <button aria-label="关闭导航" @click="closePanels">✕</button>
        </div>
        <div v-show="bookmarkOpen" class="overflow-auto px-3 pb-4">
          <div class="flex items-center justify-between">
            <h2 class="font-semibold">书签</h2>
            <button
              class="rounded border px-2 py-1 text-xs"
              @click="addBookmark"
            >
              添加当前位置
            </button>
          </div>
          <p v-if="!bookmarks.length" class="mt-3 text-sm">暂无书签</p>
          <div
            v-for="entry in bookmarks"
            :key="entry.cfi"
            class="mt-2 flex gap-2"
          >
            <button
              class="min-w-0 flex-1 truncate text-left text-sm"
              @click="goTo(entry.cfi)"
            >
              {{ entry.label }} · {{ entry.percentage }}%</button
            ><button
              class="text-xs"
              :aria-label="'删除书签 ' + entry.label"
              @click="removeBookmark(entry.cfi)"
            >
              删除
            </button>
          </div>
        </div>
        <div
          v-show="searchOpen"
          ref="resultsEl"
          class="overflow-auto px-3 pb-4"
        >
          <form class="flex gap-2" @submit.prevent="searchBook">
            <input
              v-model="searchQuery"
              aria-label="搜索书内文字"
              placeholder="搜索书内文字"
              class="min-w-0 flex-1 rounded border p-2 text-sm"
              :class="theme.surface"
            /><button :disabled="searching" class="rounded border p-2 text-sm">
              {{ searching ? '搜索中…' : '搜索' }}
            </button>
          </form>
          <p class="mt-2 text-xs">最多显示 100 条结果</p>
          <button
            v-for="result in searchResults"
            :key="result.cfi"
            class="mt-2 block w-full border-b p-2 text-left text-sm"
            :class="theme.border"
            @click="goTo(result.cfi)"
          >
            <template v-for="(part, i) in highlight(result.excerpt)" :key="i"
              ><mark v-if="i === 1">{{ part }}</mark
              ><template v-else>{{ part }}</template></template
            >
          </button>
          <p
            v-if="!searching && searchQuery && !searchResults.length"
            class="mt-2 text-sm"
          >
            暂无结果
          </p>
        </div>

        <nav
          v-show="tab === '目录'"
          ref="tocEl"
          class="toc-scroll relative overflow-auto pb-6"
        >
          <button
            v-if="activeIndex >= 0"
            class="w-full text-xs"
            @click="locate"
          >
            定位当前章节
          </button>
          <div
            v-for="(item, i) in toc"
            v-show="!hiddenRows.has(i)"
            :key="i"
            class="flex"
          >
            <button
              v-if="toc[i + 1]?.depth > item.depth"
              :aria-expanded="!collapsed.has(i)"
              :aria-label="'展开或折叠 ' + item.label"
              @click="collapsed.has(i) ? collapsed.delete(i) : collapsed.add(i)"
            >
              {{ collapsed.has(i) ? '›' : '⌄' }}
            </button>
            <button
              :ref="(el) => (tocItemEls[i] = el)"
              class="block w-full truncate px-4 py-2 text-left text-sm transition-colors"
              :class="[theme.hover, activeIndex === i ? theme.active : '']"
              :style="{ paddingLeft: 16 + item.depth * 14 + 'px' }"
              :title="item.label"
              @click="goTo(item.href)"
            >
              {{ item.label || '—' }}
            </button>
          </div>
          <p v-if="!toc.length" class="px-4 py-2 text-sm" :class="theme.muted">
            无目录信息
          </p>
        </nav>
      </aside>

      <!-- Reading area -->
      <main
        class="relative min-w-0 flex-1 touch-pan-y"
        @click.self="onContentClick"
        @touchstart.self="onTouchStart"
        @touchend.self="onTouchEnd"
      >
        <div
          ref="viewer"
          class="absolute inset-y-0"
          :style="{ insetInline: prefs.margin + 'px' }"
        ></div>

        <!-- loading / error overlay -->
        <div
          v-if="loading || errorMsg"
          class="absolute inset-0 z-30 flex items-center justify-center"
          :class="theme.surface"
        >
          <div v-if="errorMsg" class="px-6 text-center">
            <p class="font-medium text-red-500">{{ errorMsg }}</p>
            <button
              class="mt-4 rounded-lg bg-violet-600 px-4 py-2 text-sm text-white"
              @click="emit('close')"
            >
              返回
            </button>
          </div>
          <div v-else class="flex items-center gap-3" :class="theme.muted">
            <svg class="h-6 w-6 animate-spin" viewBox="0 0 24 24" fill="none">
              <circle
                class="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                stroke-width="4"
              />
              <path
                class="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 0 1 8-8V0C5.4 0 0 5.4 0 12h4z"
              />
            </svg>
            <span>正在解析电子书…</span>
          </div>
        </div>
      </main>
    </div>

    <footer
      v-show="toolbarVisible"
      class="reader-footer safe-x relative border-t text-xs"
      :class="[theme.surface, theme.border]"
    >
      <output
        v-if="preview !== null"
        class="absolute bottom-full left-1/2 mb-2 max-w-full -translate-x-1/2 truncate rounded-xl px-4 py-2 shadow"
        :class="theme.surface"
        >{{ previewChapter }} · {{ preview }}%</output
      >
      <div class="flex items-center gap-2 px-3">
        <button
          class="rounded p-1 transition-colors"
          :class="theme.hover"
          title="上一页"
          @click="prev"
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
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>
        <input
          type="range"
          min="0"
          max="100"
          :value="preview ?? progress"
          :disabled="!locationsReady"
          aria-label="跳转阅读进度"
          class="min-w-0 flex-1 accent-violet-600"
          @input="preview = Number($event.target.value)"
          @pointercancel="preview = null"
          @change="jumpToPercentage($event.target.value)"
        />
        <button
          v-if="jumpBack"
          class="shrink-0 underline"
          @click="returnToPosition"
        >
          返回
        </button>
        <button
          class="rounded p-1 transition-colors"
          :class="theme.hover"
          title="下一页"
          @click="next"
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
            <polyline points="9 18 15 12 9 6" />
          </svg>
        </button>
        <span class="w-10 text-right tabular-nums">{{
          locationsReady ? (preview ?? progress) + '%' : '…'
        }}</span>
      </div>
      <nav class="flex items-center justify-around text-sm">
        <button
          v-for="name in tabs"
          :key="name"
          :aria-label="name"
          @click="openPanel(name)"
        >
          {{ name }}
        </button>
        <button
          title="阅读设置"
          aria-label="阅读设置"
          @click="settingsOpen = true"
        >
          Aa 排版
        </button>
      </nav>
    </footer>
  </div>
</template>
