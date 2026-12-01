// Who may use Orca's relay in this run, and where each tool sits on it. A bot's token reaches its
// home's tools under /bot-tools; the host's token, shared by every non-bot session, reaches the host
// MCP list's under /mcp-servers, and its command servers Orca runs once under /mcp-processes. A bot
// that takes the host list reaches all of them with its own token.
import { createHash, randomBytes } from 'node:crypto'
import { resolve } from 'node:path'

/** The folders a token reaches: its bot's home, and the host's MCP server list when it may use it. */
export type RelayFolders = { bot?: string; host?: string }

/** The chat a bot's token was granted for, so a tool call can be tied back to it. */
export type RelaySessionScope = { sessionId: string; account: string }

/** Whom a token was granted to: a bot, or every other session (`MCP_HOST_LIST_RELAY_OWNER`). */
export type RelayGrant = { owner: string; folders: RelayFolders } & Partial<RelaySessionScope>

/** The one owner every non-bot session's grant is under; it never names a bot (bot ids are UUIDs). */
export const MCP_HOST_LIST_RELAY_OWNER = 'mcp-host-list'

/** Ties a bot chat's tool calls to that chat (SPC); a bot it claims gets a token per chat. */
export type BotToolRequestBinding = {
  accountForBot: (botId: string) => string | null
  bind: (url: string, grant: RelayGrant, body: Buffer) => Buffer
}

let requestBinding: BotToolRequestBinding | null = null

export function setRelayRequestBinding(binding: BotToolRequestBinding | null): void {
  requestBinding = binding
}

/** `body` as the request binding sends it on to `url`. */
export function boundRelayBody(
  url: string,
  grant: RelayGrant,
  body: Buffer | undefined
): Buffer | undefined {
  return body && requestBinding ? requestBinding.bind(url, grant, body) : body
}

function sessionScopeOf(owner: string, sessionId: string | undefined): RelaySessionScope | null {
  const account = sessionId ? requestBinding?.accountForBot(owner) : null
  return account && sessionId ? { account, sessionId } : null
}

const PATH = /^\/(bot-tools|mcp-servers|mcp-processes)\/([A-Za-z0-9_-]{8,64})\/mcp(?:\?.*)?$/

const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex')

/** A tool's relay address. */
export function relayToolUrl(
  origin: string,
  scope: keyof RelayFolders,
  credentialId: string
): string {
  return `${origin}/${scope === 'bot' ? 'bot-tools' : 'mcp-servers'}/${credentialId}/mcp`
}

/** A host list command server's address: Orca runs it once on the host for every session. */
export function relayProcessUrl(origin: string, serverId: string): string {
  return `${origin}/mcp-processes/${serverId}/mcp`
}

/** What a request path names; null for any other path. */
export type RelayToolPath =
  /** A tool whose saved values Orca adds, by its credential id, in its grant's folder. */
  | { scope: keyof RelayFolders; credentialId: string; process?: undefined }
  /** A command server in the host's list that Orca runs once, by its id. */
  | { scope: 'host'; process: string; credentialId?: undefined }

export function relayToolPath(path: string): RelayToolPath | null {
  const match = PATH.exec(path)
  if (!match) {
    return null
  }
  if (match[1] === 'mcp-processes') {
    return { scope: 'host', process: match[2]! }
  }
  return { scope: match[1] === 'mcp-servers' ? 'host' : 'bot', credentialId: match[2]! }
}

const VERIFIED_HOST_FOLDERS = new WeakSet<RelayFolders>()

/** Marks `folders` as verified against the current host config so `adopt` may keep its `host` reach. */
export function verifiedRelayFolders(folders: RelayFolders): RelayFolders {
  VERIFIED_HOST_FOLDERS.add(folders)
  return folders
}

const resolvedFolders = (folders: RelayFolders): RelayFolders => ({
  ...(folders.bot ? { bot: resolve(folders.bot) } : {}),
  ...(folders.host ? { host: resolve(folders.host) } : {})
})

/**
 * One token per owner for this run of Orca; only a hash of it is kept as the grant's key. Agents a
 * daemon kept from an earlier run carry that run's token, which the daemon hands back (`adopt`).
 */
export class RelayGrants {
  private readonly grants = new Map<string, RelayGrant>()
  private readonly tokens = new Map<string, string>()
  /** A bound bot's per-chat tokens, by owner then chat. */
  private readonly sessionTokens = new Map<string, Map<string, string>>()
  /** Each owner's token hashes, kept agents' included. */
  private readonly hashesOf = new Map<string, Set<string>>()
  /** Per-owner host MCP revocation state and monotonic generation to guard async grants. */
  private readonly hostRevocation = new Map<string, { gen: number; active: boolean }>()

  /** Monotonic host-MCP revocation generation for `owner`. */
  hostRevocationGeneration(owner: string): number {
    return this.hostRevocation.get(owner)?.gen ?? 0
  }

  /** True while `owner` has an active host-MCP revocation not yet superseded by a fresh host grant. */
  isHostRevoked(owner: string): boolean {
    return this.hostRevocation.get(owner)?.active === true
  }

  /**
   * The owner's token, now reaching only `folders`, as the owner's latest launch named them. A bot
   * the request binding claims gets its own token for each chat `sessionId`.
   */
  grant(
    owner: string,
    folders: RelayFolders,
    hostRevocationGeneration?: number,
    sessionId?: string
  ): string {
    const staleHostGrant =
      folders.host !== undefined &&
      hostRevocationGeneration !== undefined &&
      hostRevocationGeneration !== this.hostRevocationGeneration(owner)
    const scope = sessionScopeOf(owner, sessionId)
    const scopeKey = scope ? JSON.stringify([scope.account, scope.sessionId]) : null
    const existingToken =
      scopeKey === null ? this.tokens.get(owner) : this.sessionTokens.get(owner)?.get(scopeKey)
    if (staleHostGrant && existingToken) {
      // Never let a stale launch overwrite a newer fresh grant (which may have re-enabled host).
      return existingToken
    }
    const effective = staleHostGrant
      ? folders.bot !== undefined
        ? { bot: folders.bot }
        : {}
      : folders
    if (folders.host !== undefined && !staleHostGrant) {
      const current = this.hostRevocation.get(owner)
      if (current) {
        current.active = false
      }
    }
    let token = existingToken
    if (!token) {
      token = randomBytes(32).toString('base64url')
      if (scopeKey === null) {
        this.tokens.set(owner, token)
      } else {
        const chats = this.sessionTokens.get(owner) ?? new Map<string, string>()
        chats.set(scopeKey, token)
        this.sessionTokens.set(owner, chats)
      }
    }
    const reach = resolvedFolders(effective)
    // Every token of the owner, kept agents' included, reaches only what its latest launch named.
    for (const hash of this.hashesOf.get(owner) ?? []) {
      const grant = this.grants.get(hash)
      if (grant) {
        grant.folders = reach
      }
    }
    this.set(hashToken(token), { owner, folders: reach, ...scope })
    return token
  }

  /** A kept agent's token no daemon start holds any more; the owner's current one stays. */
  forget(token: string): void {
    const hash = hashToken(token)
    const grant = this.grants.get(hash)
    if (
      grant &&
      this.tokens.get(grant.owner) !== token &&
      !this.isSessionToken(grant.owner, token)
    ) {
      this.grants.delete(hash)
      this.hashesOf.get(grant.owner)?.delete(hash)
    }
  }

  /**
   * A kept agent's token from an earlier run of Orca, reaching `folders` as the current config names
   * them. It becomes the owner's current one when the owner has none yet, so new launches share it.
   * Unverified bot grants drop `host` so a daemon's cache can never grant host MCP access blindly.
   */
  adopt(owner: string, token: string, folders: RelayFolders): void {
    const safeFolders =
      owner !== MCP_HOST_LIST_RELAY_OWNER && !VERIFIED_HOST_FOLDERS.has(folders)
        ? folders.bot
          ? { bot: folders.bot }
          : {}
        : folders
    this.set(hashToken(token), { owner, folders: resolvedFolders(safeFolders) })
    if (!this.tokens.has(owner)) {
      this.tokens.set(owner, token)
    }
  }

  /** Removes host MCP list access from every token of `owner`, keeping any bot home reach. */
  dropHost(owner: string): void {
    this.hostRevocation.set(owner, { gen: this.hostRevocationGeneration(owner) + 1, active: true })
    for (const hash of this.hashesOf.get(owner) ?? []) {
      const grant = this.grants.get(hash)
      if (grant?.folders.host !== undefined) {
        grant.folders = grant.folders.bot ? { bot: grant.folders.bot } : {}
      }
    }
  }

  of(token: string): RelayGrant | undefined {
    return this.grants.get(hashToken(token))
  }

  /** Every token of the owner stops working, kept agents' included. */
  revoke(owner: string): void {
    // Advance generation instead of deleting so in-flight grants captured before revoke stay stale.
    this.hostRevocation.set(owner, { gen: this.hostRevocationGeneration(owner) + 1, active: true })
    for (const hash of this.hashesOf.get(owner) ?? []) {
      this.grants.delete(hash)
    }
    this.hashesOf.delete(owner)
    this.tokens.delete(owner)
    this.sessionTokens.delete(owner)
  }

  clear(): void {
    this.grants.clear()
    this.tokens.clear()
    this.sessionTokens.clear()
    this.hashesOf.clear()
    this.hostRevocation.clear()
  }

  private isSessionToken(owner: string, token: string): boolean {
    return [...(this.sessionTokens.get(owner)?.values() ?? [])].includes(token)
  }

  private set(hash: string, grant: RelayGrant): void {
    const earlier = this.grants.get(hash)
    if (earlier && earlier.owner !== grant.owner) {
      this.hashesOf.get(earlier.owner)?.delete(hash)
    }
    this.grants.set(hash, grant)
    const hashes = this.hashesOf.get(grant.owner) ?? new Set<string>()
    hashes.add(hash)
    this.hashesOf.set(grant.owner, hashes)
  }
}
