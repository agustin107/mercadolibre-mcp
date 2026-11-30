// OAuth2 para Mercado Libre — soporta 3 modos (en orden de prioridad):
// 0. Supabase (SUPABASE_URL + SUPABASE_SERVICE_KEY) — lee de oauth_tokens, refresheado por n8n
// 1. Token directo (ML_ACCESS_TOKEN) — se salta tras un 401 para forzar refresh
// 2. Auto-refresh (ML_CLIENT_ID + ML_CLIENT_SECRET + ML_REFRESH_TOKEN) — refresh interno
//
// Se puede forzar el modo con ML_AUTH_MODE=standalone (salta 0 y 1 → usa el
// auto-refresh aunque haya Supabase configurado, para habilitar el lease CAS).
// Sin ML_AUTH_MODE, el comportamiento por default es el histórico (0 → 1 → 2).
//
// ⛔ REGLA PARA AGENTES/LLMs: NUNCA pedir refresh manual. Este módulo refresca solo
// (single-flight). Única excepción: invalid_grant → re-OAuth inicial, no curl refresh.
//
// REGLA DE LOGGING (no negociable): JAMÁS se loguea el valor de un token (ni
// truncado). Solo "presente/ausente" o "refrescado ok" (ver docs/PLAN-fusion-mercadolibre-mcp.md B2).
//
// SERIALIZACIÓN DEL REFRESH (el refresh_token de ML es de un solo uso: rota en cada
// refresh; dos refresh concurrentes revocan la cuenta con invalid_grant en el segundo):
//   - single-flight in-process: una sola promesa de refresh por proceso (Blocker A).
//   - lease CAS cross-proceso: si además hay Supabase, se adquiere un lease en la fila
//     de oauth_tokens (refresh_in_progress/locked_until) antes de refrescar, para
//     serializar entre réplicas. Fallback: sin Supabase, sólo single-flight in-process.
//     Ver migrations/0001_oauth_tokens_lease.sql y docs/PLAN-fusion-mercadolibre-mcp.md B1.
//   - persistencia local: si hay ML_ENV_FILE / .env.local, el access/refresh rotado
//     se escribe ahí (env-file.ts).

import { persistEnvVar, resolveEnvFilePath } from './env-file.js'
import { existsSync, readFileSync } from 'node:fs'
import type { MLConfig, TokenData } from './types.js'
import {
  isSupabaseModeEnabled,
  getAccessTokenFromSupabase,
  clearSupabaseTokenCache,
  tryAcquireRefreshLease,
  releaseRefreshLease,
  persistRefreshedToken,
  readTokenRow,
  waitForFreshDbToken,
} from './token-store.js'

const ML_AUTH_URL = 'https://api.mercadolibre.com/oauth/token'

// Margen de seguridad: tratar el token como vencido 5 min antes del expiry real.
const REFRESH_MARGIN_MS = 5 * 60 * 1000

let cachedToken: TokenData | null = null
/** single-flight: si ya hay un refresh en curso, todos los callers comparten esa promesa. */
let refreshInflight: Promise<TokenData> | null = null
/** refresh_token rotado por ML en runtime (para persistir a la DB). Nunca se loguea el valor. */
let rotatedRefreshToken: string | null = null
/** Tras un 401, no reusar ML_ACCESS_TOKEN stale; ir a auto-refresh. */
let skipDirectToken = false
/** Access tokens que ML rechazó con 401: no se reusan aunque el disco diga que siguen vivos. */
const rejectedAccessTokens = new Set<string>()

/** Relee access/refresh del disco antes de refrescar (el script kitmaq_sync puede haber rotado). */
function reloadFromEnvFile(): void {
  const filePath = resolveEnvFilePath()
  if (!filePath || !existsSync(filePath)) return
  for (const line of readFileSync(filePath, 'utf8').split('\n')) {
    const m = line.match(/^(ML_ACCESS_TOKEN|ML_REFRESH_TOKEN|ML_ACCESS_TOKEN_EXPIRES_AT)=(.*)$/)
    if (m) process.env[m[1]] = m[2].trim()
  }
}

export function getConfig(): MLConfig {
  const clientId = process.env.ML_CLIENT_ID || ''
  const clientSecret = process.env.ML_CLIENT_SECRET || ''
  const refreshToken = process.env.ML_REFRESH_TOKEN || ''
  const siteId = process.env.ML_SITE_ID || 'MLA'

  return { clientId, clientSecret, refreshToken, siteId }
}

/** Cuenta a la que apunta el lease/fila de oauth_tokens (default 'miami', igual que token-store). */
function accountLabel(): string {
  return process.env.ML_ACCOUNT_LABEL || 'miami'
}

/** ¿El usuario forzó el modo standalone (auto-refresh) aunque haya Supabase? */
function forcedStandalone(): boolean {
  return (process.env.ML_AUTH_MODE || '').trim().toLowerCase() === 'standalone'
}

export async function getAccessToken(): Promise<string> {
  const standalone = forcedStandalone()

  // Modo 0: Supabase (multi-tenant, refresheado por n8n). Se salta si se fuerza standalone.
  if (!standalone && isSupabaseModeEnabled()) {
    return getAccessTokenFromSupabase()
  }

  // Modo 1: Token directo (gestionado externamente por n8n, cron, etc.).
  // Se ignora si un 401 ya marcó el token como stale.
  if (!standalone) {
    const directToken = process.env.ML_ACCESS_TOKEN
    if (directToken && !skipDirectToken) {
      return directToken
    }
  }

  // Modo 2: Auto-refresh con OAuth2.
  if (cachedToken && cachedToken.expiresAt > Date.now() + REFRESH_MARGIN_MS) {
    return cachedToken.accessToken
  }

  if (refreshInflight) {
    const tok = await refreshInflight
    return tok.accessToken
  }

  const p = refreshTokenFlow().finally(() => {
    refreshInflight = null
  })
  refreshInflight = p
  const tok = await p
  return tok.accessToken
}

/**
 * Orquesta el refresh. Con Supabase configurado, serializa cross-proceso con un
 * lease CAS sobre oauth_tokens; sin Supabase, sólo el single-flight in-process
 * (que ya envuelve a este flujo) protege la carrera.
 */
async function refreshTokenFlow(): Promise<TokenData> {
  reloadFromEnvFile()
  // Si el access del disco sigue vivo (>5 min), usarlo sin gastar el refresh_token.
  // ML_ACCESS_TOKEN_EXPIRES_AT del script es epoch seconds; tolerar ms también.
  let expiresMs = Number(process.env.ML_ACCESS_TOKEN_EXPIRES_AT || 0)
  if (expiresMs > 0 && expiresMs < 1e12) expiresMs *= 1000
  const diskAccess = process.env.ML_ACCESS_TOKEN || ''
  if (diskAccess && !rejectedAccessTokens.has(diskAccess) && expiresMs > Date.now() + REFRESH_MARGIN_MS) {
    cachedToken = { accessToken: diskAccess, expiresAt: expiresMs }
    skipDirectToken = false
    return cachedToken
  }
  const config = getConfig()

  if (!config.clientId || !config.clientSecret || !config.refreshToken) {
    throw new Error(
      'Configurá ML_ACCESS_TOKEN (token directo) o ML_CLIENT_ID + ML_CLIENT_SECRET + ML_REFRESH_TOKEN (auto-refresh). ' +
      'Si usás n8n para renovar el token, configurá ML_ACCESS_TOKEN.'
    )
  }

  // Sin Supabase: sólo single-flight in-process (límite documentado: multi-proceso
  // sin Supabase no serializa entre procesos).
  if (!isSupabaseModeEnabled()) {
    const tok = await callMlRefresh(config)
    cachedToken = tok
    return tok
  }

  // Con Supabase: lease CAS cross-proceso.
  const label = accountLabel()
  const acquired = await tryAcquireRefreshLease(label)
  if (!acquired) {
    console.error('[ml-mcp] Lease de refresh ocupado por otro proceso; esperando token fresco desde la DB...')
    const row = await waitForFreshDbToken(label, REFRESH_MARGIN_MS)
    cachedToken = { accessToken: row.accessToken, expiresAt: row.expiresAt }
    return cachedToken
  }

  try {
    const row = await readTokenRow(label)
    if (row && row.expiresAt > Date.now() + REFRESH_MARGIN_MS) {
      console.error('[ml-mcp] Token ya fresco en la DB (refrescado por otro proceso); no se refresca.')
      cachedToken = { accessToken: row.accessToken, expiresAt: row.expiresAt }
      return cachedToken
    }

    const tok = await callMlRefresh(config)
    await persistRefreshedToken(label, {
      accessToken: tok.accessToken,
      expiresAt: tok.expiresAt,
      refreshToken: rotatedRefreshToken ?? undefined,
    })
    cachedToken = tok
    return tok
  } finally {
    await releaseRefreshLease(label).catch((e) =>
      console.error(`[ml-mcp] No se pudo liberar el lease de refresh (no fatal): ${(e as Error).message}`)
    )
  }
}

/** POST /oauth/token con grant_type=refresh_token. Serializado por el caller. */
async function callMlRefresh(config: MLConfig): Promise<TokenData> {
  const response = await fetch(ML_AUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: config.refreshToken,
    }),
  })

  if (!response.ok) {
    throw new Error(
      `Error renovando token ML (HTTP ${response.status}). ` +
      'Verificá que ML_CLIENT_ID, ML_CLIENT_SECRET y ML_REFRESH_TOKEN sean correctos.'
    )
  }

  const data = await response.json() as {
    access_token: string
    expires_in: number
    refresh_token?: string
  }

  skipDirectToken = false
  persistEnvVar('ML_ACCESS_TOKEN', data.access_token)
  persistEnvVar('ML_ACCESS_TOKEN_EXPIRES_AT', String(Math.floor(Date.now() / 1000) + Number(data.expires_in || 21600)))

  if (data.refresh_token && data.refresh_token !== config.refreshToken) {
    process.env.ML_REFRESH_TOKEN = data.refresh_token
    rotatedRefreshToken = data.refresh_token
    persistEnvVar('ML_REFRESH_TOKEN', data.refresh_token)
    console.error('[ml-mcp] Refresh token rotado por ML (persistido, valor no logueado).')
  }

  console.error('[ml-mcp] Access token refrescado ok.')
  return {
    accessToken: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  }
}

export function clearTokenCache(): void {
  if (cachedToken) rejectedAccessTokens.add(cachedToken.accessToken)
  if (process.env.ML_ACCESS_TOKEN) rejectedAccessTokens.add(process.env.ML_ACCESS_TOKEN)
  cachedToken = null
  refreshInflight = null
  rotatedRefreshToken = null
  skipDirectToken = true
  clearSupabaseTokenCache()
}
