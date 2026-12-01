// The credential store read off the event loop, and writes that also hold its cross-process lock.
import { readFile } from 'node:fs/promises'
import { withFileTransactionLock } from '../filesystem/file-transaction-lock'
import { parseStoredFile, type Stored } from './bot-tool-credential-envelope'
import {
  botToolCredentialsPath,
  botToolCredentialsTransaction,
  type BotToolCredentialsReader
} from './bot-tool-credentials'
import { readerFor } from './bot-tool-credentials-async'

/** The store as read once off the event loop; each entry is opened only when first asked for. */
export type BotToolCredentialSnapshot = BotToolCredentialsReader & {
  /** `botToolCredentialFingerprints`'s answer from this read. */
  fingerprints: (ids: ReadonlySet<string>) => Map<string, unknown>
}

async function readCredentialText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null
    }
    throw error
  }
}

/** As `botToolCredentialFingerprints` counts them: a sign-in's address and grant, else its envelope. */
function fingerprintsOf(stored: Stored, ids: ReadonlySet<string>): Map<string, unknown> {
  return new Map(
    [...ids].sort().map((id) => {
      const entry = stored[id]?.entry
      return [
        id,
        entry?.kind === 'oauth'
          ? [entry.kind, entry.url, entry.grant]
          : (stored[id]?.envelope ?? null)
      ]
    })
  )
}

export async function readBotToolCredentialSnapshot(
  folder: string
): Promise<BotToolCredentialSnapshot> {
  const text = await readCredentialText(botToolCredentialsPath(folder))
  const { stored } = parseStoredFile(folder, text)
  return { ...readerFor(stored), fingerprints: (ids) => fingerprintsOf(stored, ids) }
}

/** `botToolCredentialsTransaction` that also holds the store's file lock against other Orca processes. */
export function botToolCredentialWriteTransaction<T>(
  folder: string,
  work: () => T | Promise<T>
): Promise<T> {
  return botToolCredentialsTransaction(folder, () =>
    withFileTransactionLock(botToolCredentialsPath(folder), async () => work())
  )
}
