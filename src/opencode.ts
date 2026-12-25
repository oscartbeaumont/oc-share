import { readFileSync } from "node:fs"
import { opencodeServiceFile } from "./paths.ts"
import type { Model } from "./types.ts"

export type Rule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }
export type Session = {
  id: string
  title?: string
  model?: Model
  location: { directory: string }
  time: { updated: number }
}
export type Message = {
  id: string
  type: string
  text?: string
  outcome?: string
  finish?: string
  error?: { message?: string }
  content?: { type: string; text?: string }[]
  time: { created: number }
}

export interface OpenCode {
  projects(): Promise<{ directory: string }[]>
  sessions(input: { directory?: string; limit: number }): Promise<Session[]>
  session(id: string): Promise<Session>
  create(input: {
    directory: string
    title?: string
    agent?: string
    model?: Model
    permissions?: Rule[]
    metadata?: Record<string, unknown>
  }): Promise<Session>
  restrict(id: string, permissions: Rule[]): Promise<void>
  prompt(id: string, text: string): Promise<{ id: string }>
  interrupt(id: string): Promise<void>
  /** Newest first. */
  messages(id: string): Promise<Message[]>
  active(id: string): Promise<boolean>
  needsInput(id: string): Promise<boolean>
  defaultModel(directory: string): Promise<Model | undefined>
}

export class OpenCodeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

function endpoint() {
  // Read on every call: the service picks a new port and password when it restarts.
  const info = JSON.parse(readFileSync(opencodeServiceFile, "utf8")) as { url: string; password?: string }
  const url = new URL(info.url)
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("OpenCode is not on this machine")
  return { url, password: info.password }
}

async function call<T>(method: string, path: string, query: Record<string, string | undefined> = {}, body?: unknown) {
  const { url, password } = endpoint()
  const target = new URL(path, url)
  for (const [key, value] of Object.entries(query)) if (value !== undefined) target.searchParams.set(key, value)
  const response = await fetch(target, {
    method,
    headers: {
      "content-type": "application/json",
      ...(password ? { authorization: `Basic ${btoa(`opencode:${password}`)}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text()
  if (!response.ok) throw new OpenCodeError(response.status, `OpenCode ${method} ${path}: ${response.status}`)
  if (!text) return undefined as T
  const json = JSON.parse(text)
  return (json && typeof json === "object" && "data" in json ? json.data : json) as T
}

const session = (id: string) => `/api/session/${encodeURIComponent(id)}`

export const opencode: OpenCode = {
  async projects() {
    const list = await call<{ directory?: string; canonical?: string; worktree?: string }[]>("GET", "/api/project")
    return list.flatMap((project) => {
      const directory = project.canonical ?? project.directory ?? project.worktree
      return directory ? [{ directory }] : []
    })
  },
  sessions: ({ directory, limit }) =>
    call("GET", "/api/session", { directory, limit: String(limit), order: "desc", parentID: "null" }),
  session: (id) => call("GET", session(id)),
  create: ({ directory, ...input }) => call("POST", "/api/session", {}, { ...input, location: { directory } }),
  restrict: (id, permissions) => call("PATCH", session(id), {}, { permissions }),
  prompt: (id, text) => call("POST", `${session(id)}/prompt`, {}, { text, delivery: "queue" }),
  interrupt: async (id) => {
    await call("POST", `${session(id)}/interrupt`, { resume: "false" })
  },
  messages: (id) => call("GET", `${session(id)}/message`, { order: "desc", limit: "100" }),
  active: async (id) => id in (await call<Record<string, unknown>>("GET", "/api/session/active")),
  needsInput: async (id) => {
    const [permissions, forms] = await Promise.all([
      call<unknown[]>("GET", `${session(id)}/permission`),
      call<unknown[]>("GET", `${session(id)}/form`),
    ])
    return permissions.length + forms.length > 0
  },
  defaultModel: async (directory) => {
    // OpenCode reports no model while it reloads a project it had unloaded.
    for (let attempt = 0; attempt < 20; attempt++) {
      const model = await call<Model | null>("GET", "/api/model/default", { "location[directory]": directory })
      if (model) return { providerID: model.providerID, id: model.id }
      await Bun.sleep(500)
    }
  },
}