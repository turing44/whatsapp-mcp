import { createBaileysProvider } from './baileys.js'

// The bridge owns authorization and the archive. A provider owns its socket,
// its private device state and normalized incoming events.
//
// start resolves when listeners are ready. onStatus reports subsequent
// connection changes, including QR data that must remain private.
// verifyOwner must resolve before onEvent receives any data.
// await stop before moving or replacing the device directory.
export function createProvider({ provider = 'baileys', ...options }) {
  if (provider === 'baileys') return createBaileysProvider(options)
  throw new Error('Proveedor de WhatsApp no disponible.')
}
