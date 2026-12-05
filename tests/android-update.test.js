import { expect, test } from 'bun:test'
import { selectAndroidUpdate } from '../src/reader/android-update.js'

function release(version = '1.10.0') {
  const tag = `v${version}`
  const name = `anywhere-reader-${tag}.apk`
  return {
    tag_name: tag,
    assets: [{
      name, state: 'uploaded',
      browser_download_url: `https://github.com/co1in9/anywhere_reader/releases/download/${tag}/${name}`
    }]
  }
}

test('offers a newer official stable APK using numeric version comparison', () => {
  expect(selectAndroidUpdate('1.2.9', release())).toEqual({ tag: 'v1.10.0', version: '1.10.0' })
  expect(selectAndroidUpdate('1.10.0', release())).toBeNull()
  expect(selectAndroidUpdate('1.11.0', release())).toBeNull()
})

test('ignores previews, missing packages, and APK URLs outside the official release', () => {
  for (const data of [
    release('2.0.0-beta'),
    { ...release(), prerelease: true },
    { ...release(), draft: true },
    { ...release(), assets: [] },
    { ...release(), assets: [{ ...release().assets[0], browser_download_url: 'https://example.org/update.apk' }] },
    { ...release(), assets: [{ ...release().assets[0], state: 'new' }] },
    null
  ]) {
    expect(selectAndroidUpdate('1.2.0', data)).toBeNull()
  }
})
