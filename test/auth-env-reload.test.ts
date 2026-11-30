// auth.ts relee ML_ACCESS_TOKEN / ML_REFRESH_TOKEN / ML_ACCESS_TOKEN_EXPIRES_AT del
// .env antes de refrescar, porque otro proceso (el sync de kitmaq-ops) puede haber
// rotado el token. Estos tests fijan ese contrato.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOUR_S = 3600

function freshEnv(fileContent: string): string {
  process.env.ML_AUTH_MODE = 'standalone'
  process.env.ML_CLIENT_ID = 'test-client-id'
  process.env.ML_CLIENT_SECRET = 'test-client-secret'
  process.env.ML_REFRESH_TOKEN = 'TG-refresh-en-memoria'
  delete process.env.ML_ACCESS_TOKEN
  delete process.env.ML_ACCESS_TOKEN_EXPIRES_AT
  const file = join(mkdtempSync(join(tmpdir(), 'ml-mcp-reload-test-')), '.env.local')
  writeFileSync(file, fileContent, 'utf8')
  process.env.ML_ENV_FILE = file
  return file
}

function mockRefresh(access = 'access-refrescado') {
  const original = globalThis.fetch
  const bodies: URLSearchParams[] = []
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    bodies.push(new URLSearchParams(String(init?.body ?? '')))
    return {
      ok: true,
      status: 200,
      json: async () => ({ access_token: access, expires_in: 21600 }),
      text: async () => '',
    } as Response
  }) as typeof fetch
  return { bodies, restore: () => { globalThis.fetch = original } }
}

async function loadAuth() {
  const mod = await import(`../src/auth.ts?t=${Date.now()}-${Math.random()}`)
  return mod as typeof import('../src/auth.ts')
}

test('usa el access vivo del .env sin gastar el refresh_token', async () => {
  const exp = Math.floor(Date.now() / 1000) + HOUR_S
  freshEnv(`ML_ACCESS_TOKEN=access-del-disco\nML_ACCESS_TOKEN_EXPIRES_AT=${exp}\n`)
  const mock = mockRefresh()
  try {
    const { getAccessToken } = await loadAuth()
    assert.equal(await getAccessToken(), 'access-del-disco')
    assert.equal(mock.bodies.length, 0, 'no debe llamar a /oauth/token')
  } finally { mock.restore() }
})

test('acepta ML_ACCESS_TOKEN_EXPIRES_AT en milisegundos', async () => {
  const expMs = Date.now() + HOUR_S * 1000
  freshEnv(`ML_ACCESS_TOKEN=access-ms\nML_ACCESS_TOKEN_EXPIRES_AT=${expMs}\n`)
  const mock = mockRefresh()
  try {
    const { getAccessToken } = await loadAuth()
    assert.equal(await getAccessToken(), 'access-ms')
    assert.equal(mock.bodies.length, 0)
  } finally { mock.restore() }
})

test('si el access del disco vence en menos de 5 min, refresca con el refresh_token del disco y persiste el vencimiento', async () => {
  const exp = Math.floor(Date.now() / 1000) + 60
  const file = freshEnv(`ML_ACCESS_TOKEN=access-por-vencer\nML_ACCESS_TOKEN_EXPIRES_AT=${exp}\nML_REFRESH_TOKEN=TG-rotado-por-el-sync\n`)
  const mock = mockRefresh('access-nuevo')
  try {
    const { getAccessToken } = await loadAuth()
    assert.equal(await getAccessToken(), 'access-nuevo')
    assert.equal(mock.bodies.length, 1)
    assert.equal(mock.bodies[0].get('refresh_token'), 'TG-rotado-por-el-sync', 'debe usar el refresh rotado en disco, no el de memoria')
    const saved = readFileSync(file, 'utf8')
    assert.match(saved, /^ML_ACCESS_TOKEN=access-nuevo$/m)
    const savedExp = Number(saved.match(/^ML_ACCESS_TOKEN_EXPIRES_AT=(\d+)$/m)?.[1])
    const now = Math.floor(Date.now() / 1000)
    assert.ok(savedExp >= now + 21600 - 5 && savedExp <= now + 21600 + 5, 'vencimiento en epoch segundos')
  } finally { mock.restore() }
})

test('tras un 401 no reusa el access del disco aunque diga que sigue vivo', async () => {
  const exp = Math.floor(Date.now() / 1000) + HOUR_S
  freshEnv(`ML_ACCESS_TOKEN=access-revocado\nML_ACCESS_TOKEN_EXPIRES_AT=${exp}\n`)
  const mock = mockRefresh('access-tras-401')
  try {
    const { getAccessToken, clearTokenCache } = await loadAuth()
    assert.equal(await getAccessToken(), 'access-revocado')
    clearTokenCache() // lo que hace client.ts al recibir un 401
    assert.equal(await getAccessToken(), 'access-tras-401')
    assert.equal(mock.bodies.length, 1)
  } finally { mock.restore() }
})

test('tras un 401 sí toma un access nuevo que otro proceso dejó en el disco', async () => {
  const exp = Math.floor(Date.now() / 1000) + HOUR_S
  const file = freshEnv(`ML_ACCESS_TOKEN=access-revocado\nML_ACCESS_TOKEN_EXPIRES_AT=${exp}\n`)
  const mock = mockRefresh()
  try {
    const { getAccessToken, clearTokenCache } = await loadAuth()
    assert.equal(await getAccessToken(), 'access-revocado')
    clearTokenCache()
    writeFileSync(file, `ML_ACCESS_TOKEN=access-del-sync\nML_ACCESS_TOKEN_EXPIRES_AT=${exp}\n`, 'utf8')
    assert.equal(await getAccessToken(), 'access-del-sync')
    assert.equal(mock.bodies.length, 0)
  } finally { mock.restore() }
})
