import {
    createCipheriv, createDecipheriv, createHmac, randomBytes, scrypt, timingSafeEqual,
} from 'node:crypto'
import { promisify } from 'node:util'
import { TOTP, Secret } from 'otpauth'

const derivePassword = promisify(scrypt)
const passwordOptions = { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 * 1024 }
const scryptPattern = /^scrypt-17-8-1[.]([a-f0-9]{32})[.]([a-f0-9]{64})$/
const dummyPassword = 'scrypt-17-8-1.' + '0'.repeat(32) + '.' + '0'.repeat(64)
const totpIssuer = 'WhatsApp MCP'
let passwordJobs = 0

export class PasswordBusy extends Error {}

async function derive(password, salt) {
    if (passwordJobs >= 2) throw new PasswordBusy()
    passwordJobs += 1
    try {
        return await derivePassword(password, salt, 32, passwordOptions)
    } finally {
        passwordJobs -= 1
    }
}

export function validPassword(password) {
    return typeof password === 'string' && Array.from(password).length >= 12 &&
        Buffer.byteLength(password) <= 1024
}

export async function hashPassword(password) {
    const salt = randomBytes(16)
    const digest = await derive(password, salt)
    return 'scrypt-17-8-1.' + salt.toString('hex') + '.' + digest.toString('hex')
}

export async function checkPassword(password, encoded) {
    if (typeof password !== 'string' || Buffer.byteLength(password) > 1024) return false
    const stored = scryptPattern.exec(encoded ?? '')
    const [, salt, digest] = stored ?? scryptPattern.exec(dummyPassword)
    const actual = await derive(password, Buffer.from(salt, 'hex'))
    return timingSafeEqual(actual, Buffer.from(digest, 'hex')) && Boolean(stored)
}

export function token() {
    return randomBytes(32).toString('base64url')
}

export function isToken(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
}

export function equalToken(left, right) {
    return isToken(left) && isToken(right) && timingSafeEqual(Buffer.from(left), Buffer.from(right))
}

export function createCrypto(secret) {
    if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) {
        throw new Error('Configura un secreto de identidad de al menos 32 bytes.')
    }
    const key = createHmac('sha256', secret).update('wa-identity:encryption:v1').digest()
    function digest(purpose, data) {
        return createHmac('sha256', secret).update('wa-identity:v1:' + purpose + ':').update(data).digest()
    }
    function seal(purpose, value) {
        const nonce = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', key, nonce)
        cipher.setAAD(Buffer.from(purpose))
        const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
        return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64url')
    }
    function open(purpose, value) {
        const encoded = Buffer.from(value, 'base64url')
        const decipher = createDecipheriv('aes-256-gcm', key, encoded.subarray(0, 12))
        decipher.setAuthTag(encoded.subarray(12, 28))
        decipher.setAAD(Buffer.from(purpose))
        return Buffer.concat([decipher.update(encoded.subarray(28)), decipher.final()]).toString('utf8')
    }
    return { digest, seal, open }
}

export function newTotpSecret() {
    return new Secret({ size: 20 }).base32
}

function authenticator(secret, email) {
    return new TOTP({ issuer: totpIssuer, label: email, secret, algorithm: 'SHA1', digits: 6, period: 30 })
}

export function totpUrl(secret, email) {
    return authenticator(secret, email).toString()
}

export function totpStep(secret, input, timestamp = Date.now()) {
    if (typeof input !== 'string' || !/^\d{6}$/.test(input)) return null
    const delta = authenticator(secret, '').validate({ token: input, window: 1, timestamp })
    return delta === null ? null : Math.floor(timestamp / 30000) + delta
}
