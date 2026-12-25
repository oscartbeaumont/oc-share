import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { createHash, randomBytes } from "node:crypto"
import { activityLog, shareDir, stateFile } from "./paths.ts"
import type { Model, RequestStatus, Role } from "./types.ts"

export type Invite = { id: string; codeHash: string; name: string; role: Role; directory?: string; expiresAt: number }
export type Grant = {
  id: string
  name: string
  role: Role
  directory?: string
  client?: string
  expiresAt: number
  access?: { hash: string; expiresAt: number }
  refreshHash?: string
  usedRefreshHashes: string[]
}
export type PromptRequest = {
  id: string
  grantID: string
  name: string
  directory: string
  sessionID?: string
  title?: string
  prompt: string
  model: Model
  createdAt: number
  status: RequestStatus
}
export type SharedSession = { id: string; grantID: string; messageIDs: string[] }

export type State = {
  enabled: boolean
  secret: string
  invites: Invite[]
  grants: Grant[]
  requests: PromptRequest[]
  sessions: SharedSession[]
}

export const hash = (value: string) => createHash("sha256").update(value).digest("hex")
export const token = (prefix: string, bytes = 32) => `${prefix}_${randomBytes(bytes).toString("base64url")}`

const empty = (): State => ({
  enabled: false,
  secret: randomBytes(32).toString("base64url"),
  invites: [],
  grants: [],
  requests: [],
  sessions: [],
})

export function readState(file = stateFile): State | undefined {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  return JSON.parse(text)
}

export type Store = { state: State; save(): void; log(event: string, detail?: Record<string, unknown>): void }

export function openStore(): Store {
  mkdirSync(shareDir, { recursive: true, mode: 0o700 })
  const store: Store = {
    state: readState() ?? empty(),
    // Synchronous so a state change and its write can't interleave with another request.
    save() {
      const temporary = `${stateFile}.${process.pid}.tmp`
      writeFileSync(temporary, JSON.stringify(store.state, null, 2), { mode: 0o600 })
      renameSync(temporary, stateFile)
    },
    log(event, detail) {
      appendFileSync(activityLog, JSON.stringify({ time: new Date().toISOString(), event, ...detail }) + "\n", {
        mode: 0o600,
      })
    },
  }
  return store
}

export function memoryStore(): Store {
  return { state: empty(), save() {}, log() {} }
}