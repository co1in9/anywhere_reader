import { expect, test } from 'bun:test'
import { createWebDAVConnection } from '../src/reader/webdav-connection.js'

test('unconfigured WebDAV cannot be recovered', async () => {
  const state = {}
  const connection = createWebDAVConnection(state, () => {
    throw new Error('unexpected probe')
  })
  expect(await connection.configure({ url: '' })).toBe(false)
  expect(await connection.recover()).toBe(false)
  expect(state.status).toBe('unconfigured')
})

test('failed startup remains offline until manual recovery succeeds', async () => {
  const state = {}
  let finish
  const connection = createWebDAVConnection(
    state,
    () => new Promise((resolve) => { finish = resolve })
  )
  const startup = connection.configure({ url: 'https://dav.test' })
  expect(state.status).toBe('checking')
  finish({ ok: false, message: 'unreachable' })
  expect(await startup).toBe(false)
  expect(state).toMatchObject({ status: 'offline', error: 'unreachable' })

  const retry = connection.recover()
  expect(await connection.recover()).toBe(false)
  finish({ ok: false, message: 'still unreachable' })
  expect(await retry).toBe(false)
  expect(state).toMatchObject({ status: 'offline', error: 'still unreachable' })

  const recovery = connection.recover()
  finish({ ok: true })
  expect(await recovery).toBe(true)
  expect(state).toMatchObject({ status: 'online', error: '' })
})

test('a late probe cannot replace the state for new settings', async () => {
  const state = {}
  let finishOld
  const connection = createWebDAVConnection(state, ({ url }) =>
    url === 'https://old.test'
      ? new Promise((resolve) => { finishOld = resolve })
      : Promise.resolve({ ok: true })
  )
  const old = connection.configure({ url: 'https://old.test' })
  expect(await connection.configure({ url: 'https://new.test' })).toBe(true)
  finishOld({ ok: false, message: 'old error' })
  expect(await old).toBe(false)
  expect(state).toMatchObject({ status: 'online', error: '' })
})
