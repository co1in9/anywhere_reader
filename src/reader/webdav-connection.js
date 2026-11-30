export function createWebDAVConnection(state, testConnection) {
  let config

  async function probe(current, recovering = false) {
    state.status = recovering ? 'recovering' : 'checking'
    state.error = ''
    const result = await testConnection(current)
    if (current !== config) return false
    state.status = result.ok ? 'online' : 'offline'
    state.error = result.ok ? '' : result.message
    return result.ok
  }

  async function configure(next) {
    config = { ...next }
    if (config.url) return probe(config)
    state.status = 'unconfigured'
    state.error = ''
    return false
  }

  async function recover() {
    if (state.status !== 'offline') return false
    return probe(config, true)
  }

  return { configure, recover }
}
