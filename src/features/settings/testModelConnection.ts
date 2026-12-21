import { pythonClient } from '@/services/pythonClient'
import { isLocalConnection, normalizeConnection, type ModelConnection } from './modelConnection'

export async function requestModelConnectionTest(input: ModelConnection): Promise<boolean> {
  const connection = normalizeConnection(input)
  const config = {
    protocol: connection.protocol,
    model: connection.modelName,
    api_key: connection.apiKey || (isLocalConnection(connection.baseURL) ? 'local' : ''),
    base_url: connection.baseURL,
  }
  const result = window.electronAPI?.piTestConnection
    ? await window.electronAPI.piTestConnection(config)
    : await pythonClient.send<{ ok: boolean }>('rpc.agent.test_connection', config)
  return result.ok
}
