import { basename, isAbsolute } from "node:path"
import type { Message, OpenCode, Rule } from "./opencode.ts"
import { hash, token, type Grant, type PromptRequest, type Store } from "./store.ts"
import type { InviteResult, Model, Role, Status } from "./types.ts"

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
export const INVITE_TTL = 10 * MINUTE
export const GRANT_TTL: Record<Role, number> = { owner: 30 * DAY, guest: DAY }
const MAX_PROMPT = 32_000
const MAX_PENDING_PER_GRANT = 5
// An owner invite needs no name: once used, it takes the connected app's.
const OWNER_NAME = "My agent"
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789"

// Applied after the agent's own rules, where the last match wins. `grep` and symlinks can still
// reveal .env files, and symlinks can leave the project; see SECURITY.md.
export const GUEST_RULES: Rule[] = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "deny" },
  { action: "read", resource: "*.env.*", effect: "deny" },
  { action: "external_directory", resource: "*", effect: "deny" },
]

/** An error whose message is safe to show to an outside caller. */
export class ShareError extends Error {}

export type Turn = { prompt: string; reply?: string; error?: string }

export type Share = ReturnType<typeof createShare>

export function createShare(store: Store, api: OpenCode, now = Date.now) {
  const { state } = store

  // A request caught mid-start by a crash may already have run, so it is never retried.
  const interrupted = state.requests.filter((request) => request.status === "starting")
  for (const request of interrupted) request.status = "failed"
  if (interrupted.length > 0) store.save()

  const liveGrant = (id: string) => state.grants.find((grant) => grant.id === id && grant.expiresAt > now())

  async function endGrant(grant: Grant, event: string) {
    const sessions = state.sessions.filter((session) => session.grantID === grant.id)
    state.grants = state.grants.filter((item) => item !== grant)
    state.requests = state.requests.filter((request) => request.grantID !== grant.id)
    state.sessions = state.sessions.filter((session) => session.grantID !== grant.id)
    store.save()
    store.log(event, { grant: grant.id, name: grant.name })
    await Promise.allSettled(
      sessions.map(async (session) => {
        if (await api.active(session.id)) await api.interrupt(session.id)
      }),
    )
  }

  function track(grant: Grant, sessionID: string, messageID: string) {
    const known = state.sessions.find((session) => session.id === sessionID && session.grantID === grant.id)
    if (known) known.messageIDs.push(messageID)
    else state.sessions.push({ id: sessionID, grantID: grant.id, messageIDs: [messageID] })
    store.save()
  }

  function checkPrompt(prompt: string) {
    if (!prompt.trim()) throw new ShareError("The prompt is empty.")
    if (prompt.length > MAX_PROMPT) throw new ShareError(`The prompt is over ${MAX_PROMPT} characters.`)
  }

  /** Finds a session or request the caller may use. Unknown and forbidden IDs look the same. */
  function find(grant: Grant, id: string): { request?: PromptRequest; sessionID?: string } {
    const request = state.requests.find((item) => item.id === id && item.grantID === grant.id)
    if (request) return { request, sessionID: request.status === "approved" ? request.sessionID : undefined }
    if (grant.role === "owner" && id.startsWith("ses")) return { sessionID: id }
    if (state.sessions.some((session) => session.id === id && session.grantID === grant.id)) return { sessionID: id }
    throw new ShareError("No session or request with that ID.")
  }

  async function queueGuestPrompt(grant: Grant, input: { prompt: string; title?: string; sessionID?: string }) {
    checkPrompt(input.prompt)
    const directory = grant.directory!
    const model =
      (input.sessionID && (await api.session(input.sessionID)).model) || (await api.defaultModel(directory))
    if (!model) throw new ShareError("OpenCode has no model selected.")
    if (!liveGrant(grant.id)) throw new ShareError("Your access has ended.")
    const pending = state.requests.filter((item) => item.grantID === grant.id && item.status === "pending")
    if (pending.length >= MAX_PENDING_PER_GRANT) throw new ShareError("Too many prompts are waiting for approval.")
    const request: PromptRequest = {
      id: token("req", 12),
      grantID: grant.id,
      name: grant.name,
      directory,
      sessionID: input.sessionID,
      title: input.title?.slice(0, 200),
      prompt: input.prompt,
      model: { providerID: model.providerID, id: model.id },
      createdAt: now(),
      status: "pending",
    }
    state.requests.push(request)
    store.save()
    store.log("request.created", { request: request.id, grant: grant.id, name: grant.name })
    return { id: request.id, status: "waiting_for_approval" }
  }

  async function sessionStatus(grant: Grant, sessionID: string) {
    const active = await api.active(sessionID)
    if (active) return (await api.needsInput(sessionID)) ? "needs_input_on_host" : "running"
    const messages = await api.messages(sessionID)
    const last = state.sessions.find((item) => item.id === sessionID && item.grantID === grant.id)?.messageIDs.at(-1)
    const index = messages.findIndex((message) => (last ? message.id === last : message.type === "user"))
    if (last && index === -1 && messages.length < 100) return "running"
    const idle = messages.slice(0, index === -1 ? undefined : index).find((message) => message.type === "idle")
    if (idle) return idle.outcome ?? "succeeded"
    // The prompt was accepted but its run hasn't been marked active yet.
    const message = messages[index]
    return message && now() - message.time.created < 10_000 ? "running" : "stopped"
  }

  async function status(grant: Grant, id: string) {
    const found = find(grant, id)
    if (found.request && !found.sessionID) {
      const { status } = found.request
      return { status: status === "pending" ? "waiting_for_approval" : status === "starting" ? "running" : status }
    }
    return { status: await sessionStatus(grant, found.sessionID!), sessionID: found.sessionID }
  }

  async function read(grant: Grant, id: string) {
    const { sessionID } = find(grant, id)
    const current = await status(grant, id)
    if (!sessionID) return { ...current, turns: [] as Turn[] }
    const messages = (await api.messages(sessionID)).toReversed()
    const own = state.sessions.find((item) => item.id === sessionID && item.grantID === grant.id)?.messageIDs ?? []
    return { ...current, turns: transcript(messages, grant.role === "guest" ? new Set(own) : undefined) }
  }

  return {
    store,

    grant: liveGrant,

    view(): Pick<Status, "invites" | "grants" | "requests"> {
      return {
        invites: state.invites
          .filter((invite) => invite.expiresAt > now())
          .map(({ codeHash, ...invite }) => invite),
        grants: state.grants
          .filter((grant) => grant.expiresAt > now())
          .map(({ id, name, role, directory, client, expiresAt }) => ({ id, name, role, directory, client, expiresAt })),
        requests: state.requests
          .filter((request) => request.status === "pending" && liveGrant(request.grantID))
          .map(({ id, name, directory, sessionID, prompt, model, createdAt }) => ({
            id,
            name,
            directory,
            sessionID,
            prompt,
            model,
            createdAt,
          })),
      }
    },

    invite(input: { role: Role; name?: string; directory?: string }): InviteResult {
      const name = input.name?.trim().slice(0, 80) || (input.role === "owner" ? OWNER_NAME : "")
      if (!name) throw new ShareError("Give this guest a name.")
      if (input.role === "guest" && !(input.directory && isAbsolute(input.directory)))
        throw new ShareError("Open a project before inviting a guest.")
      const random = crypto.getRandomValues(new Uint32Array(12))
      const code = Array.from(random, (value) => CODE_ALPHABET[value % CODE_ALPHABET.length]).join("")
      const expiresAt = now() + INVITE_TTL
      const id = token("inv", 12)
      state.invites.push({
        id,
        codeHash: hash(code),
        name,
        role: input.role,
        directory: input.role === "guest" ? input.directory : undefined,
        expiresAt,
      })
      store.save()
      store.log("invite.created", { name, role: input.role })
      return { id, code: code.match(/.{4}/g)!.join("-"), expiresAt }
    },

    /** Spends a one-time code and returns the new grant. */
    redeem(code: string, client: string) {
      const codeHash = hash(code.toUpperCase().replace(/[^A-Z0-9]/g, ""))
      const invite = state.invites.find((item) => item.codeHash === codeHash && item.expiresAt > now())
      if (!invite) return
      state.invites = state.invites.filter((item) => item !== invite)
      const grant: Grant = {
        id: token("grant", 12),
        name: invite.role === "owner" && invite.name === OWNER_NAME ? client.slice(0, 80) : invite.name,
        role: invite.role,
        directory: invite.directory,
        client: client.slice(0, 80),
        expiresAt: now() + GRANT_TTL[invite.role],
        usedRefreshHashes: [],
      }
      state.grants.push(grant)
      store.save()
      store.log("grant.created", { grant: grant.id, name: grant.name, role: grant.role, client: grant.client })
      return grant
    },

    /** Ends a grant or cancels an unused invite. */
    async revoke(id: string) {
      const grant = state.grants.find((item) => item.id === id)
      if (grant) return endGrant(grant, "grant.revoked")
      state.invites = state.invites.filter((invite) => invite.id !== id)
      store.save()
    },

    async approve(id: string) {
      const request = state.requests.find((item) => item.id === id)
      const grant = request && liveGrant(request.grantID)
      if (!request || !grant || request.status !== "pending") throw new ShareError("That request is no longer waiting.")
      request.status = "starting"
      store.save()
      store.log("request.approved", { request: id, grant: grant.id, name: grant.name })
      try {
        let sessionID = request.sessionID
        if (sessionID) {
          const session = await api.session(sessionID)
          if (session.location.directory !== request.directory)
            throw new ShareError("That session has moved to another project.")
          await api.restrict(sessionID, GUEST_RULES)
        } else {
          const session = await api.create({
            directory: request.directory,
            title: request.title ?? `${request.name}: ${request.prompt.slice(0, 60)}`,
            model: request.model,
            permissions: GUEST_RULES,
            metadata: { "oc-share": { guest: request.name } },
          })
          sessionID = session.id
        }
        if (!liveGrant(grant.id)) throw new ShareError("Their access ended before the prompt could run.")
        const message = await api.prompt(sessionID, request.prompt)
        request.sessionID = sessionID
        request.status = "approved"
        if (liveGrant(grant.id)) track(grant, sessionID, message.id)
        else await api.interrupt(sessionID)
        return { sessionID }
      } catch (error) {
        request.status = "failed"
        store.save()
        throw error
      }
    },

    dismiss(id: string) {
      const request = state.requests.find((item) => item.id === id)
      if (request?.status !== "pending") throw new ShareError("That request is no longer waiting.")
      request.status = "dismissed"
      store.save()
      store.log("request.dismissed", { request: id, name: request.name })
    },

    /** Ends expired grants and drops expired invites. */
    async sweep() {
      const live = state.invites.filter((invite) => invite.expiresAt > now())
      if (live.length !== state.invites.length) {
        state.invites = live
        store.save()
      }
      for (const grant of state.grants.filter((item) => item.expiresAt <= now())) await endGrant(grant, "grant.expired")
    },

    async listProjects(grant: Grant) {
      if (grant.role === "guest") return [{ name: basename(grant.directory!) }]
      return (await api.projects()).map(({ directory }) => ({ name: basename(directory), directory }))
    },

    async listSessions(grant: Grant, directory?: string) {
      if (grant.role === "owner")
        return (await api.sessions({ directory, limit: 20 })).map((session) => ({
          id: session.id,
          title: session.title,
          directory: session.location.directory,
          updated: new Date(session.time.updated).toISOString(),
        }))
      const own = state.sessions.filter((session) => session.grantID === grant.id)
      return Promise.all(own.map(async ({ id }) => ({ id, title: (await api.session(id)).title })))
    },

    async startSession(grant: Grant, input: { prompt: string; directory?: string; title?: string; agent?: string; model?: Model }) {
      if (grant.role === "guest") return queueGuestPrompt(grant, { prompt: input.prompt, title: input.title })
      checkPrompt(input.prompt)
      if (!input.directory || !isAbsolute(input.directory))
        throw new ShareError("Pass a project directory from list_projects.")
      const session = await api.create({
        directory: input.directory,
        title: input.title,
        agent: input.agent,
        model: input.model,
        metadata: { "oc-share": { owner: grant.name } },
      })
      const message = await api.prompt(session.id, input.prompt)
      track(grant, session.id, message.id)
      store.log("prompt.sent", { grant: grant.id, name: grant.name, session: session.id })
      return { id: session.id, status: "running" }
    },

    async sendPrompt(grant: Grant, id: string, prompt: string) {
      const { sessionID } = find(grant, id)
      if (!sessionID) throw new ShareError("That request hasn't started a session yet.")
      if (grant.role === "guest") return queueGuestPrompt(grant, { prompt, sessionID })
      checkPrompt(prompt)
      const message = await api.prompt(sessionID, prompt)
      track(grant, sessionID, message.id)
      store.log("prompt.sent", { grant: grant.id, name: grant.name, session: sessionID })
      return { id: sessionID, status: "running" }
    },

    async wait(grant: Grant, id: string, seconds: number, signal?: AbortSignal) {
      const deadline = Date.now() + seconds * 1000
      while (true) {
        const current = await status(grant, id)
        const waiting = current.status === "waiting_for_approval" || current.status === "running"
        if (!waiting || signal?.aborted || Date.now() >= deadline || !liveGrant(grant.id)) return read(grant, id)
        await Bun.sleep(500)
      }
    },

    read,

    async stop(grant: Grant, id: string) {
      const { request, sessionID } = find(grant, id)
      if (request?.status === "pending") {
        request.status = "dismissed"
        store.save()
        return { status: "dismissed" }
      }
      if (sessionID) await api.interrupt(sessionID)
      return status(grant, id)
    },
  }
}

/**
 * Pairs each prompt with its answer. With `own` (guests), only those prompts are included and only the
 * final answer is kept, so text written between tool calls and the host's own messages stay private.
 */
export function transcript(messages: Message[], own?: Set<string>): Turn[] {
  const turns: Turn[] = []
  let turn: Turn | undefined
  for (const message of messages) {
    if (message.type === "user") {
      turn = own && !own.has(message.id) ? undefined : { prompt: message.text ?? "" }
      if (turn) turns.push(turn)
    }
    if (message.type !== "assistant" || !turn) continue
    if (message.error) turn.error = own ? "The run failed." : (message.error.message ?? "The run failed.")
    const text = (message.content ?? []).flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n")
    if (!text || (own && message.finish === "tool-calls")) continue
    turn.reply = own || !turn.reply ? text : `${turn.reply}\n\n${text}`
  }
  return turns
}