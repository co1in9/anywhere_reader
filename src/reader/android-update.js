const REPOSITORY = 'co1in9/anywhere_reader'
const RELEASES = `https://api.github.com/repos/${REPOSITORY}/releases/latest`
const VERSION = /^(\d{1,9})\.(\d{1,9})(?:\.(\d{1,9}))?$/

function versionParts(version) {
  return typeof version === 'string'
    ? VERSION.exec(version)?.slice(1).map((part) => Number(part || 0))
    : null
}

export function selectAndroidUpdate(installed, release) {
  const tag = release?.tag_name
  if (release?.draft || release?.prerelease || typeof tag !== 'string' ||
      !/^v\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(tag)) return null
  const version = tag.slice(1)
  const current = versionParts(installed)
  if (!current) return null
  const latest = versionParts(version)
  const firstDifference = latest.findIndex((part, index) => part !== current[index])
  if (firstDifference === -1 || latest[firstDifference] < current[firstDifference]) return null

  const name = `anywhere-reader-${tag}.apk`
  const url = `https://github.com/${REPOSITORY}/releases/download/${tag}/${name}`
  const apk = Array.isArray(release.assets) && release.assets.some((asset) =>
    asset?.name === name && asset.state === 'uploaded' && asset.browser_download_url === url
  )
  return apk ? { tag, version } : null
}

export async function checkAndroidUpdate(installed) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 8000)
  try {
    const response = await fetch(RELEASES, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: controller.signal
    })
    if (!response.ok) return null
    return selectAndroidUpdate(installed, await response.json())
  } finally {
    clearTimeout(timeout)
  }
}
