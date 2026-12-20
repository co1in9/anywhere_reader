// Start Vite first, then run: node tests/browser-reading-progress.mjs http://localhost:5173
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const url = new URL('/tests/browser.html', process.argv[2] || 'http://localhost:5173')
const profile = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'reader-test-'))
const chrome = spawn(process.env.CHROMIUM || 'chromium', [
  '--headless=new', '--disable-gpu', '--remote-debugging-port=0',
  `--user-data-dir=${profile}`, 'about:blank'
], { stdio: ['ignore', 'ignore', 'pipe'] })
const closed = once(chrome, 'close')
let socket

try {
  let port
  for await (const chunk of chrome.stderr) {
    port = chunk.toString().match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1]
    if (port) break
  }
  assert.ok(port, 'Chromium did not open a DevTools port')
  const [tab] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  socket = new WebSocket(tab.webSocketDebuggerUrl)
  await once(socket, 'open')

  let id = 0
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const request = ++id
      function receive(event) {
        const reply = JSON.parse(event.data)
        if (reply.id !== request) return
        socket.removeEventListener('message', receive)
        if (reply.error) reject(new Error(reply.error.message))
        else resolve(reply.result)
      }
      socket.addEventListener('message', receive)
      socket.send(JSON.stringify({ id: request, method, params }))
    })
  }
  async function evaluate(expression) {
    const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    assert.ok(!reply.exceptionDetails, reply.exceptionDetails?.exception?.description)
    return reply.result.value
  }
  async function until(expression) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await evaluate(expression)) return
      await delay(50)
    }
    assert.fail(`Timed out waiting for ${expression}`)
  }

  const shelf = 'document.querySelector(\'[aria-label^="阅读 "]\')'
  const next = 'document.querySelector(\'[title="下一页"]\')'
  const close = 'document.querySelector(\'[title="关闭书籍"]\')'
  const saved = 'Object.values(JSON.parse(localStorage.getItem("anywhere-reader:progress") || "{}"))[0]'
  const offset = 'document.querySelector(".epub-container")?.scrollLeft'
  const hidden = `Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.visibilityState`
  const pagehide = 'window.dispatchEvent(new Event("pagehide"))'
  const exitPaths = [
    ['return to shelf', `${close}.click()`],
    ['document hidden', hidden],
    ['pagehide', pagehide]
  ]

  const viewport = (width, height, mobile = true) =>
    send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
  await viewport(390, 844)
  await send('Emulation.setTouchEmulationEnabled', {enabled:true})
  await send('Page.navigate', { url: url.href })
  await until(`!!${shelf}`)
  await evaluate(`${shelf}.click()`)
  await until(`!!${next} && !!(${saved})?.cfi`)
  const size = 'document.querySelector("main").clientHeight'
  const tap = x => evaluate(`(() => {
    const frame = document.querySelector("iframe")
    frame.contentDocument.body.dispatchEvent(new MouseEvent("click", {
      view: frame.contentWindow, bubbles: true, clientX: ${x} - frame.getBoundingClientRect().left
    }))
  })()`)
  const before = await evaluate(size)
  assert.equal(await evaluate(`${close}.getClientRects().length`), 0, 'open mobile books with full text visible')
  await tap(195)
  await until(`${close}.getClientRects().length > 0`)
  await evaluate(`const slider=document.querySelector('[aria-label="跳转阅读进度"]')
    slider.value=55; slider.dispatchEvent(new Event('input'))`)
  await until(`document.querySelector('footer')?.innerText.includes('55%')`)
  assert.equal(await evaluate(offset),0,'previewing a target must not turn pages')
  await evaluate(`slider.dispatchEvent(new Event('pointercancel'))`)
  await delay(150)
  assert.equal(await evaluate(size), before, 'toolbar must not resize the reading area')
  await tap(310)
  await until(`${offset} > 0`)
  await tap(80)
  await until(`${offset} === 0`)
  await tap(195)
  await evaluate(`document.querySelector('[aria-label="阅读设置"]').click()`)
  await until(`!!document.querySelector('[aria-label="关闭阅读设置"]')`)
  assert.equal(await evaluate(size), before)
  const pageWidth = 'document.querySelector(".epub-container").clientWidth'
  const originalWidth = await evaluate(pageWidth)
  await evaluate(`const margin=document.querySelector('input[type=range][max="40"]')
    margin.value=32; margin.dispatchEvent(new Event('change'))`)
  await until(`${pageWidth} < ${originalWidth}`)
  await evaluate(`document.querySelector('[aria-label="关闭阅读设置"]').click()`)
  const touch = (type,x) => send('Input.dispatchTouchEvent',{type,touchPoints:x?[{x,y:360}]:[]})
  await until(`document.querySelector('iframe')?.style.visibility==='visible' && document.elementFromPoint(385,360)?.tagName==='MAIN'`)
  await evaluate(`(async()=>{for(let i=0;i<6;i++) await new Promise(requestAnimationFrame)})()`)
  await touch('touchStart',385)
  await touch('touchEnd')
  await until(`${offset} > 0`)
  await touch('touchStart',80)
  for (const x of [115,150,185,220,255]) await touch('touchMove',x)
  await touch('touchEnd')
  await until(`${offset} === 0`)
  console.log('PASS: touch at outer page margin and swipe across the iframe')
  await evaluate(`${close}.click()`)
  await until(`!!${shelf}`)
  console.log('Mobile toolbar, settings and paginated taps passed')
  const columns = `getComputedStyle(${shelf}.parentElement).gridTemplateColumns.split(' ').length`
  assert.equal(await evaluate(columns), 3)
  await viewport(320, 640)
  await until(`${columns} === 2`)
  assert.equal(await evaluate('document.documentElement.scrollWidth'), 320)
  const clickLabel = label => evaluate(`document.querySelector('[aria-label="${label}"]').click()`)
  await clickLabel('书架选项')
  await clickLabel('关闭书架选项')
  await evaluate(`${shelf}.click()`)
  await until(`!!${next} && !!document.querySelector('iframe')`)
  await tap(160)
  await clickLabel('目录')
  await clickLabel('切换至书签')
  await until(`document.body.innerText.includes('添加当前位置')`)
  await clickLabel('切换至搜索')
  await until(`!!document.querySelector('[aria-label="搜索书内文字"]')`)
  await evaluate(`const searchField=document.querySelector('[aria-label="搜索书内文字"]')
    searchField.value='阅读体验'
    searchField.dispatchEvent(new Event('input'))
    searchField.form.requestSubmit()`)
  await until(`document.querySelector('mark')?.textContent === '阅读体验'`)
  await clickLabel('关闭导航')
  assert.equal(await evaluate(size), 640)
  await evaluate(`${close}.click()`)
  await until(`!!${shelf}`)
  console.log('PASS: narrow shelf and unified navigation')
  await evaluate(`${shelf}.dispatchEvent(new PointerEvent('pointerdown',{pointerId:1,button:0}))`)
  await until(`document.body.innerText.includes('已选 1')`)
  await evaluate(`${shelf}.dispatchEvent(new PointerEvent('pointerup',{pointerId:1}));${shelf}.click()`)
  await clickLabel('批量标记已读')
  await until(`(${saved})?.status === "finished"`)
  await evaluate(`${shelf}.click()`)
  await until(`!!${next} && !!document.querySelector("iframe")`)
  await tap(160)
  await clickLabel('阅读设置')
  await evaluate(`const mode=document.querySelector('[aria-label="翻页模式"]');mode.value="left";mode.dispatchEvent(new Event("change"))`)
  await clickLabel('关闭阅读设置')
  await delay(150)
  await tap(60)
  await until(`${offset} > 0`)
  await tap(290)
  await until(`${offset} === 0`)
  await evaluate(`${close}.click()`)
  await until(`!!${shelf}`)
  console.log('PASS: long press, batch status and left-handed taps')
  await send('Emulation.setTouchEmulationEnabled', {enabled:false})
  await viewport(780, 493, false)
  await send('Page.navigate', { url: url.href })
  await until(`!!${shelf}`)
  // Load the lazy reader chunk once, then exercise navigation without a network.
  await evaluate(`${shelf}.click()`)
  await until(`!!${next} && !!(${saved})?.cfi`)
  await evaluate(`${close}.click()`)
  await until(`!!${shelf}`)
  await send('Network.enable')
  await send('Network.emulateNetworkConditions', {
    offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1
  })
  assert.equal(await evaluate('navigator.onLine'), false)
  await evaluate(`
    window.realFrame = window.requestAnimationFrame;
    window.requestAnimationFrame = callback => {
      // Leave the actual page turn and rendering active; hold only epub.js's
      // deferred relocation report to simulate leaving before the next frame.
      if (window.holdRelocation && callback.name === 'bound reportedLocationAfterRAF') {
        window.relocationHeld = true;
        return 0;
      }
      return window.realFrame(callback);
    };
  `)

  for (const [name, leave] of exitPaths) {
    await evaluate(`localStorage.removeItem('anywhere-reader:progress'); ${shelf}.click()`)
    await until(`!!${next} && !!(${saved})?.cfi`)
    // Let the viewer's initial ResizeObserver/reflow finish before turning.
    await evaluate(`(async () => {
      for (let i = 0; i < 6; i++) await new Promise(window.realFrame);
    })()`)
    const previous = await evaluate(saved)
    const previousOffset = await evaluate(offset)
    await evaluate(`window.holdRelocation = true; window.relocationHeld = false; ${next}.click()`)
    await until(`window.relocationHeld && ${offset} > ${previousOffset}`).catch(async (error) => {
      error.message += ': ' + JSON.stringify(await evaluate(`({
        held: window.relocationHeld, before: ${previousOffset}, offset: ${offset},
        width: document.querySelector('.epub-container')?.scrollWidth,
        chapter: document.querySelector('iframe')?.contentDocument?.title
      })`))
      throw error
    })
    const displayedOffset = await evaluate(offset)
    assert.deepEqual(await evaluate(saved), previous, 'relocation has not saved yet')
    if (name === 'pagehide') {
      // epub.js lays out a chapter before showing its iframe; a location can
      // already be available while that frame still has visibility: hidden.
      await evaluate(`document.querySelector('.epub-container iframe').style.visibility = 'hidden'; ${pagehide}`)
      assert.deepEqual(await evaluate(saved), previous, 'a laid-out but hidden page must not replace progress')
      await evaluate(`document.querySelector('.epub-container iframe').style.visibility = 'visible'`)
    }
    await evaluate(leave)
    const checkpoint = await evaluate(saved)
    assert.notEqual(checkpoint.cfi, previous.cfi, `${name} must save the newly displayed page`)
    await evaluate(`${hidden}; ${pagehide}`)
    assert.deepEqual(await evaluate(saved), checkpoint, 'unchanged position must not advance the timestamp')
    await evaluate(`window.holdRelocation = false; ${close}?.click()`)
    await until(`!!${shelf}`)
    await evaluate(`${shelf}.click()`)
    await until(`!!${next} && ${offset} === ${displayedOffset}`)
    await evaluate(`${close}.click()`)
    await until(`!!${shelf}`)
    console.log(`PASS: ${name} preserves the displayed page offline`)
  }

  await evaluate(`${shelf}.click()`)
  await until(`!!${next} && ${offset} > 0`)
  await evaluate(`(async () => {
    for (let i = 0; i < 6; i++) await new Promise(window.realFrame);
    window.holdRelocation = true;
  })()`)
  const synced = await evaluate(`(() => {
    const key = 'anywhere-reader:progress';
    const map = JSON.parse(localStorage.getItem(key));
    const [id, current] = Object.entries(map)[0];
    const newer = { ...current, cfi: 'epubcfi(/6/4!/4/2/1:0)', updatedAt: current.updatedAt + 1 };
    localStorage.setItem(key, JSON.stringify({ ...map, [id]: newer }));
    return newer;
  })()`)
  await evaluate(`${hidden}; ${pagehide}; ${close}.click()`)
  await until(`!!${shelf}`)
  assert.deepEqual(await evaluate(saved), synced, 'leaving an unchanged page must not overwrite newly synced progress')
  await evaluate('window.holdRelocation = false')
  console.log('PASS: an unchanged reader does not overwrite newer synced progress')

  const previous = await evaluate(saved)
  await evaluate(`
    window.readBook = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = () => new Promise(() => {});
    ${shelf}.click();
  `)
  await until(`!!${close}`)
  await evaluate(`${hidden}; ${pagehide}`)
  assert.deepEqual(await evaluate(saved), previous, 'opening a book must not overwrite its saved position')
  await evaluate(`${close}.click(); Blob.prototype.arrayBuffer = window.readBook`)
  await until(`!!${shelf}`)
  await evaluate(`localStorage.removeItem('anywhere-reader:progress'); ${hidden}; ${pagehide}`)
  assert.equal(await evaluate(saved), undefined, 'the shelf must not recreate stale progress')
  console.log('PASS: no stale checkpoint while loading or on the shelf')

  await evaluate(`${shelf}.click()`)
  await until(`!!${next} && !!document.querySelector('.epub-container iframe')`)
  const settings = 'document.querySelector(\'[title="阅读设置"]\')'
  const fontIncrease = 'Array.from(document.querySelectorAll("button")).find(button => button.textContent.trim() === "A+")'
  await evaluate(`${settings}.click()`)
  await until(`!!(${fontIncrease})`)
  await evaluate(`(${fontIncrease}).click()`)
  assert.equal(await evaluate(`!!(${fontIncrease})`), true, 'clicking inside should keep settings open')
  const point = await evaluate(`(() => {
    const rect = document.querySelector('.epub-container iframe').getBoundingClientRect();
    return { x: Math.round(rect.left + 40), y: Math.round(rect.top + 80) };
  })()`)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point })
  assert.equal(await evaluate(`!!(${fontIncrease})`), false, 'clicking the book should dismiss reading settings')
  await evaluate(`${close}.click()`)
  await until(`!!${shelf}`)
  console.log('PASS: reading settings dismiss on a click outside the panel')

  const offline = 'document.querySelector(\'button[aria-label="离线模式，恢复同步"]\')'
  const webdav = 'document.querySelector(\'[title="WebDAV 设置"]\')'
  await evaluate(`${webdav}.click()`)
  await until(`!!document.querySelector('[role="dialog"] input[type="url"]')`)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: 10, y: 10 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: 10, y: 10 })
  await until(`!document.querySelector('[role="dialog"]')`)
  await evaluate(`${webdav}.click()`)
  await evaluate(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const input = dialog.querySelector('input[type="url"]');
    input.value = 'https://dav.invalid/';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    Array.from(dialog.querySelectorAll('button')).find(button => button.textContent.trim() === '保存').click();
  })()`)
  await until(`!!${offline}`)
  assert.equal(await evaluate(`${offline}.closest('header')?.contains(${webdav})`), true)
  assert.equal(await evaluate(`!!document.querySelector('[title="与 WebDAV 同步"]')`), false)
  await evaluate(`${shelf}.click()`)
  await until(`${offline}?.closest('[role="status"]')?.textContent.includes('本地已保存')`)
  assert.equal(await evaluate(`!!Array.from(document.querySelectorAll('[role="status"]')).find(element => element.textContent.includes('离线模式'))`), false)
  await evaluate(`
    window.retryRequests = 0;
    const originalFetch = window.fetch;
    window.fetch = (...args) => {
      if (String(args[0]).startsWith('https://dav.invalid/')) window.retryRequests++;
      return originalFetch(...args);
    };
    ${offline}.click();
  `)
  await until(`window.retryRequests > 0 && !!${offline}`)
  await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 740, deviceScaleFactor: 1, mobile: false })
  assert.ok(await evaluate(`${offline}.getBoundingClientRect().height >= 44`))
  console.log('PASS: offline recovery is available in existing controls without a banner')

  await evaluate(`${settings}.click()`)
  const eink = 'Array.from(document.querySelectorAll("button")).find(button => button.textContent.trim() === "墨水屏")'
  assert.equal(await evaluate(`(() => {
    const range = document.createRange();
    range.selectNodeContents(${eink});
    return range.getClientRects().length;
  })()`), 1, 'the e-ink label fits on one line on a narrow screen')
  await until(`(() => {
    const root = document.querySelector('.epub-container iframe')?.contentDocument?.documentElement;
    return root && getComputedStyle(root).touchAction === 'pan-y';
  })()`)
  console.log('PASS: narrow theme labels stay on one line and the EPUB opts out of pinch zoom')
} finally {
  socket?.close()
  chrome.kill()
  await closed
  await rm(profile, { recursive: true, force: true, maxRetries: 4 })
}
