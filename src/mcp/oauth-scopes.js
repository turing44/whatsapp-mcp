import { InvalidScopeError } from '@modelcontextprotocol/sdk/server/auth/errors.js'

export const readScope = 'whatsapp.read'
export const offlineScope = 'offline_access'
export const scopes = [readScope, offlineScope]
export const accessSeconds = 3600
export const persistentSeconds = 30 * 86400

export function agreedScopes(requested, granted = scopes) {
  const selected = requested ?? granted
  if (!selected.includes(readScope) || selected.some(scope => !granted.includes(scope))) {
    throw new InvalidScopeError('Permisos de lectura no autorizados')
  }
  return granted.filter(scope => selected.includes(scope))
}
