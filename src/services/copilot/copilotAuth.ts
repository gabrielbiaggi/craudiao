/**
 * GitHub Copilot token discovery, Device Flow OAuth, and multi-account rotation.
 *
 * Auth sources (first wins per account slot):
 *  1. GITHUB_COPILOT_TOKEN env var   — explicit single token
 *  2. GITHUB_COPILOT_TOKENS env var  — comma-separated list for rotation
 *  3. GITHUB_TOKEN env var
 *  4. ~/.config/github-copilot/hosts.json  (VS Code / Neovim / gh CLI)
 *  5. ~/.config/github-copilot/apps.json   (older installs)
 *  6. Device Flow OAuth (interactive, saves to hosts.json for next time)
 *
 * Multi-account rotation:
 *  Set GITHUB_COPILOT_TOKENS=ghp_token1,ghp_token2,ghp_token3
 *  Rotation happens automatically on 429 rate-limit responses.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { logForDebugging } from '../../utils/debug.js'

// ── Types ──────────────────────────────────────────────────────

interface CopilotTokenResponse {
  token: string
  expires_at: number // unix epoch seconds
  endpoints?: {
    api?: string
  }
}

interface AccountSlot {
  githubToken: string
  cachedCopilot: CopilotTokenResponse | null
  rateLimitedUntil: number // epoch ms; 0 = not rate-limited
}

// ── Device Flow constants ──────────────────────────────────────
// From opencode's github-copilot plugin (anomalyco/opencode)
const DEVICE_FLOW_CLIENT_ID = 'Ov23li8tweQw6odWQebz'
const DEVICE_CODE_URL = 'https://github.com/login/device/code'
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const OAUTH_POLL_SAFETY_MS = 3000

// ── State ──────────────────────────────────────────────────────

let accounts: AccountSlot[] | null = null
let currentAccountIndex = 0

// ── GitHub token discovery ─────────────────────────────────────

/**
 * Locate all GitHub OAuth tokens to use as account slots.
 * Returns an array so multi-account rotation can be set up.
 */
async function loadAllGitHubTokens(): Promise<string[]> {
  const tokens: string[] = []

  // GITHUB_COPILOT_TOKENS = comma-separated list
  if (process.env.GITHUB_COPILOT_TOKENS) {
    const list = process.env.GITHUB_COPILOT_TOKENS.split(',')
      .map((t) => t.trim())
      .filter(Boolean)
    tokens.push(...list)
  }

  // GITHUB_COPILOT_TOKEN / GITHUB_TOKEN = single token
  const single = process.env.GITHUB_COPILOT_TOKEN || process.env.GITHUB_TOKEN
  if (single && !tokens.includes(single)) {
    tokens.push(single)
  }

  if (tokens.length > 0) {
    return tokens
  }

  // File-based discovery
  const configDir =
    process.env.XDG_CONFIG_HOME || join(homedir(), '.config')

  const candidateFiles = [
    join(configDir, 'github-copilot', 'hosts.json'),
    join(configDir, 'github-copilot', 'apps.json'),
  ]

  for (const file of candidateFiles) {
    try {
      const raw = await readFile(file, 'utf-8')
      const data = JSON.parse(raw) as Record<string, unknown>
      for (const [key, value] of Object.entries(data)) {
        if (
          key.includes('github.com') &&
          typeof value === 'object' &&
          value !== null &&
          'oauth_token' in value
        ) {
          const token = (value as { oauth_token: string }).oauth_token
          if (token) {
            logForDebugging(
              `[Copilot] Found GitHub token in ${file} (key=${key})`,
            )
            tokens.push(token)
          }
        }
      }
    } catch {
      // file doesn't exist or is malformed — try next
    }
  }

  return tokens
}

/**
 * Locate a single usable GitHub OAuth token (legacy helper).
 * Kept for backward compatibility; prefer multi-account paths.
 */
export async function loadGitHubToken(): Promise<string | null> {
  const all = await loadAllGitHubTokens()
  return all[0] ?? null
}

// ── Device Flow OAuth ──────────────────────────────────────────

/**
 * Run GitHub Device Flow OAuth and return the resulting access token.
 * Prints instructions to stderr. Saves the token to hosts.json for reuse.
 */
export async function runDeviceFlowLogin(): Promise<string> {
  // Step 1: Request a device code
  const deviceResp = await fetch(DEVICE_CODE_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'craudiao/1.0',
    },
    body: JSON.stringify({
      client_id: DEVICE_FLOW_CLIENT_ID,
      scope: 'read:user',
    }),
  })

  if (!deviceResp.ok) {
    throw new Error(
      `GitHub Device Flow failed to start (${deviceResp.status})`,
    )
  }

  const deviceData = (await deviceResp.json()) as {
    verification_uri: string
    user_code: string
    device_code: string
    interval: number
  }

  // Print instructions to stderr (visible even if stdout is piped)
  process.stderr.write(
    '\n╔══════════════════════════════════════════════════╗\n' +
      '║         GitHub Copilot — Device Login            ║\n' +
      '╚══════════════════════════════════════════════════╝\n' +
      `\n  1. Open: ${deviceData.verification_uri}\n` +
      `  2. Enter code: ${deviceData.user_code}\n\n` +
      '  Waiting for authorization...\n\n',
  )

  // Step 2: Poll until authorized
  let pollInterval = deviceData.interval * 1000
  while (true) {
    await new Promise((resolve) =>
      setTimeout(resolve, pollInterval + OAUTH_POLL_SAFETY_MS),
    )

    const tokenResp = await fetch(ACCESS_TOKEN_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'craudiao/1.0',
      },
      body: JSON.stringify({
        client_id: DEVICE_FLOW_CLIENT_ID,
        device_code: deviceData.device_code,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }),
    })

    if (!tokenResp.ok) {
      throw new Error(`Device Flow token poll failed (${tokenResp.status})`)
    }

    const data = (await tokenResp.json()) as {
      access_token?: string
      error?: string
      interval?: number
    }

    if (data.access_token) {
      process.stderr.write('  ✓ Authorized! Saving token...\n\n')
      await saveTokenToHostsJson(data.access_token)
      return data.access_token
    }

    if (data.error === 'authorization_pending') {
      continue
    }

    if (data.error === 'slow_down') {
      pollInterval = ((data.interval ?? deviceData.interval) + 5) * 1000
      continue
    }

    if (data.error === 'expired_token') {
      throw new Error('Device code expired. Please try again.')
    }

    if (data.error === 'access_denied') {
      throw new Error('Authorization denied by user.')
    }

    if (data.error) {
      throw new Error(`Device Flow error: ${data.error}`)
    }
  }
}

/**
 * Save a GitHub OAuth token to ~/.config/github-copilot/hosts.json
 * so subsequent runs find it automatically.
 */
async function saveTokenToHostsJson(token: string): Promise<void> {
  try {
    const configDir =
      process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
    const hostsFile = join(configDir, 'github-copilot', 'hosts.json')

    let existing: Record<string, unknown> = {}
    try {
      const raw = await readFile(hostsFile, 'utf-8')
      existing = JSON.parse(raw)
    } catch {
      // file doesn't exist yet — start fresh
    }

    existing['github.com'] = {
      ...(typeof existing['github.com'] === 'object' &&
      existing['github.com'] !== null
        ? existing['github.com']
        : {}),
      oauth_token: token,
    }

    await mkdir(dirname(hostsFile), { recursive: true })
    await writeFile(hostsFile, JSON.stringify(existing, null, 2), 'utf-8')
    logForDebugging(`[Copilot] Token saved to ${hostsFile}`)
  } catch (err) {
    // Non-fatal — token is still usable in memory this session
    logForDebugging(`[Copilot] Warning: could not save token: ${err}`)
  }
}

// ── Account slots initialisation ──────────────────────────────

async function ensureAccounts(): Promise<AccountSlot[]> {
  if (accounts !== null) return accounts

  let tokens = await loadAllGitHubTokens()

  if (tokens.length === 0) {
    // Interactive Device Flow as last resort
    logForDebugging('[Copilot] No tokens found, starting Device Flow login…')
    const token = await runDeviceFlowLogin()
    tokens = [token]
  }

  accounts = tokens.map((t) => ({
    githubToken: t,
    cachedCopilot: null,
    rateLimitedUntil: 0,
  }))

  logForDebugging(
    `[Copilot] Initialised ${accounts.length} account slot(s)`,
  )
  return accounts
}

// ── Copilot token exchange ─────────────────────────────────────

const COPILOT_TOKEN_URL =
  'https://api.github.com/copilot_internal/v2/token'

async function exchangeForCopilotToken(
  githubToken: string,
): Promise<CopilotTokenResponse> {
  const resp = await fetch(COPILOT_TOKEN_URL, {
    headers: {
      Authorization: `Token ${githubToken}`,
      'User-Agent': 'craudiao/1.0',
      Accept: 'application/json',
    },
  })

  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    throw new Error(
      `Copilot token exchange failed (${resp.status}): ${body}`,
    )
  }

  return (await resp.json()) as CopilotTokenResponse
}

// ── Public API ─────────────────────────────────────────────────

/**
 * Get a valid Copilot bearer token from the current active account slot.
 * Caches the short-lived token and re-exchanges when within 60 s of expiry.
 */
export async function getCopilotBearerToken(): Promise<string> {
  const slots = await ensureAccounts()
  const slot = slots[currentAccountIndex]!

  // Reuse cached token if not expiring soon
  if (
    slot.cachedCopilot &&
    slot.cachedCopilot.expires_at > Date.now() / 1000 + 60
  ) {
    return slot.cachedCopilot.token
  }

  logForDebugging(
    `[Copilot] Exchanging token for account slot ${currentAccountIndex}…`,
  )
  slot.cachedCopilot = await exchangeForCopilotToken(slot.githubToken)
  logForDebugging(
    `[Copilot] Token obtained, expires_at=${slot.cachedCopilot.expires_at}`,
  )

  return slot.cachedCopilot.token
}

/**
 * Force-clear the cached Copilot token for the current slot.
 * Call after receiving a 401 from the Copilot API.
 */
export function clearCopilotTokenCache(): void {
  if (accounts) {
    const slot = accounts[currentAccountIndex]
    if (slot) slot.cachedCopilot = null
  }
}

/**
 * Mark the current account slot as rate-limited and rotate to the next one.
 * Call after receiving a 429 from the Copilot API.
 *
 * @param retryAfterMs How long to back off (default 60 s).
 * @returns true if a new slot is available; false if all are exhausted.
 */
export async function rotateCopilotAccount(
  retryAfterMs = 60_000,
): Promise<boolean> {
  const slots = await ensureAccounts()

  if (slots.length <= 1) {
    return false
  }

  // Mark current slot as rate-limited
  const now = Date.now()
  const current = slots[currentAccountIndex]!
  current.rateLimitedUntil = now + retryAfterMs
  logForDebugging(
    `[Copilot] Account slot ${currentAccountIndex} rate-limited for ${retryAfterMs / 1000}s`,
  )

  // Find the next non-rate-limited slot
  for (let i = 1; i < slots.length; i++) {
    const candidate = (currentAccountIndex + i) % slots.length
    if (slots[candidate]!.rateLimitedUntil <= now) {
      currentAccountIndex = candidate
      logForDebugging(
        `[Copilot] Rotated to account slot ${currentAccountIndex}`,
      )
      return true
    }
  }

  // All slots rate-limited — use the one whose limit expires soonest
  const soonest = slots.reduce(
    (best, slot, idx) =>
      slot.rateLimitedUntil < slots[best]!.rateLimitedUntil ? idx : best,
    0,
  )
  currentAccountIndex = soonest
  logForDebugging(
    `[Copilot] All slots rate-limited, using slot ${currentAccountIndex} (limit expires soonest)`,
  )
  return false
}

/**
 * Get the Copilot chat completions endpoint from the current slot.
 */
export function getCopilotApiEndpoint(): string {
  if (accounts) {
    const slot = accounts[currentAccountIndex]
    if (slot?.cachedCopilot?.endpoints?.api) {
      return slot.cachedCopilot.endpoints.api
    }
  }
  return (
    accounts?.[currentAccountIndex]?.cachedCopilot?.endpoints?.api ||
    'https://api.githubcopilot.com'
  )
}
