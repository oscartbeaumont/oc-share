import { beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { createApp } from "../src/app.ts"
import { validRedirect } from "../src/auth.ts"
import type { Message, OpenCode, Rule, Session } from "../src/opencode.ts"
import { createShare, GUEST_RULES, transcript } from "../src/share.ts"
import { memoryStore, type Store } from "../src/store.ts"

const HOST = "https://share.test"
const REDIRECT = "http://127.0.0.1:7777/callback"
const VERIFIER = "v".repeat(50)
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

function fakeOpenCode() {
  const sessions = new Map<string, Session & { messages: Message[]; permissions?: Rule[] }>()
  const interrupted: string[] = []
  const running = new Set<string>()
  let count = 0
  const api: OpenCode = {
    projects: async () => [{ directory: "/work/app" }, { directory: "/work/secret" }],
    sessions: async () => [...sessions.values()],
    session: async (id) => sessions.get(id)!,
    create: async ({ directory, title, permissions, model }) => {
      const session = { id: `ses_${++count}`, title, model, permissions, location: { directory }, time: { updated: 0 }, messages: [] }
      sessions.set(session.id, session)
      return session
    },
    restrict: async (id, permissions) => void (sessions.get(id)!.permissions = permissions),
    prompt: async (id, text) => {
      const user = { id: `msg_${++count}`, type: "user", text, time: { created: 0 } }
      sessions.get(id)!.messages.unshift(
        { id: `msg_${++count}`, type: "idle", outcome: "succeeded", time: { created: 0 } },
        { id: `msg_${++count}`, type: "assistant", finish: "stop", content: [{ type: "text", text: `answer to ${text}` }], time: { created: 0 } },
        user,
      )
      return user
    },
    interrupt: async (id) => void interrupted.push(id),
    messages: async (id) => sessions.get(id)!.messages,
    active: async (id) => running.has(id),
    needsInput: async () => false,
    defaultModel: async () => ({ providerID: "p", id: "m" }),
  }
  return { api, sessions, interrupted, running }
}

let time: number
let store: Store
let fake: ReturnType<typeof fakeOpenCode>
let share: ReturnType<typeof createShare>
let app: (request: Request) => Promise<Response>

beforeEach(() => {
  time = Date.now()
  store = memoryStore()
  fake = fakeOpenCode()
  share = createShare(store, fake.api, () => time)
  app = createApp(share, () => HOST, () => {}, () => time)
})

const http = (path: string, init: RequestInit = {}) =>
  app(new Request(HOST + path, { redirect: "manual", ...init, headers: { host: "share.test", ...(init.headers as {}) } }))
const post = (path: string, body: Record<string, string>) => http(path, { method: "POST", body: new URLSearchParams(body) })

async function register(redirect = REDIRECT) {
  const response = await http("/oauth/register", {
    method: "POST",
    body: JSON.stringify({ client_name: "<b>Agent</b>", redirect_uris: [redirect] }),
  })
  return { response, id: ((await response.json()) as { client_id: string }).client_id }
}

async function openForm(clientID: string, extra: Record<string, string> = {}) {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientID,
    redirect_uri: REDIRECT,
    code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
    code_challenge_method: "S256",
    state: "abc",
    ...extra,
  })
  const response = await http(`/oauth/authorize?${query}`)
  const html = await response.clone().text()
  return { response, html, request: html.match(/name="request" value="([^"]+)"/)?.[1] ?? "" }
}

async function authCode(role: "owner" | "guest", name = "Ada") {
  const { code } = share.invite({ role, name, directory: "/work/app" })
  const { id } = await register()
  const { request } = await openForm(id)
  const response = await post("/oauth/authorize", { request, code })
  expect(response.status).toBe(303)
  return { clientID: id, oneTime: code, request, code: new URL(response.headers.get("location")!).searchParams.get("code")! }
}

const exchange = (clientID: string, code: string, verifier = VERIFIER) =>
  post("/oauth/token", { grant_type: "authorization_code", code, client_id: clientID, redirect_uri: REDIRECT, code_verifier: verifier })

type Tokens = { access_token: string; refresh_token: string }
async function signIn(role: "owner" | "guest", name?: string) {
  const { clientID, code } = await authCode(role, name)
  const response = await exchange(clientID, code)
  expect(response.status).toBe(200)
  return (await response.json()) as Tokens
}

const rpc = (access: string, method: string, params: unknown) =>
  http("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${access}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })

async function tool(access: string, name: string, args: Record<string, unknown> = {}) {
  const response = await rpc(access, "tools/call", { name, arguments: args })
  expect(response.status).toBe(200)
  const text = await response.text()
  const json = JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text)
  const content = json.result.content[0].text as string
  return json.result.isError ? { error: content } : JSON.parse(content)
}

describe("sign-in", () => {
  test("asks unauthenticated callers to sign in", async () => {
    const response = await http("/mcp", { method: "POST" })
    expect(response.status).toBe(401)
    expect(response.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp")
  })

  test("only answers on its own host and routes", async () => {
    expect((await http("/mcp", { headers: { host: "localhost" } })).status).toBe(404)
    expect((await http("/api/session")).status).toBe(404)
    expect((await http("/status", { method: "POST" })).status).toBe(404)
  })

  test("one-time codes work once and expire", async () => {
    const { oneTime, request } = await authCode("owner")
    expect((await post("/oauth/authorize", { request, code: oneTime })).status).toBe(400)
    const late = share.invite({ role: "owner", name: "Late" })
    time += 11 * MINUTE
    const { id } = await register()
    expect((await post("/oauth/authorize", { request: (await openForm(id)).request, code: late.code })).status).toBe(400)
  })

  test("authorization codes work once and need the right verifier", async () => {
    const first = await authCode("owner")
    expect((await exchange(first.clientID, first.code, "x".repeat(50))).status).toBe(400)
    expect((await exchange(first.clientID, first.code)).status).toBe(400)
    const second = await authCode("owner")
    expect((await exchange(second.clientID, second.code)).status).toBe(200)
    expect((await exchange(second.clientID, second.code)).status).toBe(400)
  })

  test("refresh rotates tokens, and reuse ends access", async () => {
    const first = await signIn("owner")
    const refresh = (value: string) => post("/oauth/token", { grant_type: "refresh_token", refresh_token: value })
    const second = (await (await refresh(first.refresh_token)).json()) as Tokens
    expect((await rpc(first.access_token, "tools/list", {})).status).toBe(401)
    expect((await rpc(second.access_token, "tools/list", {})).status).toBe(200)
    expect((await refresh(first.refresh_token)).status).toBe(400)
    expect((await rpc(second.access_token, "tools/list", {})).status).toBe(401)
  })

  test("limits code guesses", async () => {
    const { id } = await register()
    const { request } = await openForm(id)
    for (let i = 0; i < 10; i++) expect((await post("/oauth/authorize", { request, code: `BAD${i}` })).status).toBe(400)
    const { code } = share.invite({ role: "owner", name: "Me" })
    expect((await post("/oauth/authorize", { request, code })).status).toBe(429)
    time += MINUTE + 1
    expect((await post("/oauth/authorize", { request, code })).status).toBe(303)
  })

  test("rejects tampered clients, unregistered redirects and missing PKCE", async () => {
    const { id } = await register()
    expect((await openForm(id + "x")).response.status).toBe(400)
    expect((await openForm(id, { redirect_uri: "https://evil.test/" })).response.status).toBe(400)
    const plain = await openForm(id, { code_challenge_method: "plain" })
    expect(plain.response.headers.get("location")).toContain("error=invalid_request")
  })

  test("escapes the app's name", async () => {
    const { html } = await openForm((await register()).id)
    expect(html).not.toContain("<b>Agent")
  })

  test("limits redirect schemes", () => {
    for (const good of ["https://claude.ai/cb", "http://localhost:1/cb", "http://127.0.0.1/cb", "cursor://auth/cb"])
      expect(validRedirect(good)).toBe(true)
    for (const bad of ["http://evil.test/cb", "javascript:alert(1)", "data:text/html,x", "https://a.test/#x", "nope"])
      expect(validRedirect(bad)).toBe(false)
  })

  test("an unnamed owner takes the app's name, and guests need one", async () => {
    await signIn("owner", "")
    expect(share.view().grants[0]!.name).toBe("<b>Agent</b>")
    expect(() => share.invite({ role: "guest", directory: "/work/app" })).toThrow()
  })

  test("stores no usable credentials", async () => {
    const { code } = share.invite({ role: "owner", name: "Me" })
    const tokens = await signIn("owner")
    const saved = JSON.stringify(store.state)
    for (const secret of [code, code.replaceAll("-", ""), tokens.access_token, tokens.refresh_token])
      expect(saved).not.toContain(secret)
  })
})

describe("owner", () => {
  test("prompts run immediately", async () => {
    const { access_token } = await signIn("owner")
    const started = await tool(access_token, "start_session", { prompt: "hi", directory: "/work/secret" })
    expect(await tool(access_token, "wait", { id: started.id, seconds: 1 })).toEqual({
      status: "succeeded",
      sessionID: started.id,
      turns: [{ prompt: "hi", reply: "answer to hi" }],
    })
    expect(fake.sessions.get(started.id)!.permissions).toBeUndefined()
  })
})

describe("guest", () => {
  const pending = () => share.view().requests

  test("prompts never run before approval", async () => {
    const { access_token } = await signIn("guest")
    const request = await tool(access_token, "start_session", { prompt: "hello" })
    expect(request.status).toBe("waiting_for_approval")
    expect(fake.sessions.size).toBe(0)
    expect(pending()).toMatchObject([{ name: "Ada", prompt: "hello", directory: "/work/app", model: { providerID: "p", id: "m" } }])

    await share.approve(request.id)
    const result = await tool(access_token, "wait", { id: request.id, seconds: 1 })
    expect(result.turns).toEqual([{ prompt: "hello", reply: "answer to hello" }])
    expect(fake.sessions.get(result.sessionID)).toMatchObject({ permissions: GUEST_RULES, location: { directory: "/work/app" } })
  })

  test("an approval runs one prompt, once", async () => {
    const { access_token } = await signIn("guest")
    const request = await tool(access_token, "start_session", { prompt: "one" })
    const results = await Promise.allSettled([share.approve(request.id), share.approve(request.id)])
    expect(results.map((result) => result.status).toSorted()).toEqual(["fulfilled", "rejected"])
    expect(fake.sessions.size).toBe(1)
    const [session] = fake.sessions.values()
    const followUp = await tool(access_token, "send_prompt", { id: session!.id, prompt: "two" })
    expect(followUp.status).toBe("waiting_for_approval")
    expect(session!.messages.filter((message) => message.type === "user")).toHaveLength(1)
  })

  test("dismissed prompts can't be approved", async () => {
    const { access_token } = await signIn("guest")
    const { id } = await tool(access_token, "start_session", { prompt: "no" })
    share.dismiss(id)
    expect(share.approve(id)).rejects.toThrow()
    expect((await tool(access_token, "read_session", { id })).status).toBe("dismissed")
    expect(fake.sessions.size).toBe(0)
  })

  test("a request interrupted by a crash is not run again", async () => {
    const { access_token } = await signIn("guest")
    const { id } = await tool(access_token, "start_session", { prompt: "x" })
    store.state.requests[0]!.status = "starting"
    const restarted = createShare(store, fake.api, () => time)
    expect(restarted.approve(id)).rejects.toThrow()
    expect(store.state.requests).toMatchObject([{ status: "failed" }])
  })

  test("can't reach other sessions, requests or projects", async () => {
    const owner = await signIn("owner")
    const ada = await signIn("guest", "Ada")
    const bob = await signIn("guest", "Bob")
    const mine = await tool(owner.access_token, "start_session", { prompt: "private", directory: "/work/secret" })
    const request = await tool(ada.access_token, "start_session", { prompt: "ada" })
    for (const name of ["read_session", "wait", "stop_session"])
      for (const id of [mine.id, request.id])
        expect(await tool(bob.access_token, name, { id })).toEqual({ error: "No session or request with that ID." })
    expect(await tool(bob.access_token, "send_prompt", { id: mine.id, prompt: "x" })).toHaveProperty("error")
    expect(await tool(bob.access_token, "list_projects")).toEqual([{ name: "app" }])
    expect(await tool(bob.access_token, "list_sessions")).toEqual([])
    await tool(bob.access_token, "start_session", { prompt: "x", directory: "/work/secret" })
    expect(pending().at(-1)!.directory).toBe("/work/app")
  })

  test("limits waiting prompts and prompt size", async () => {
    const { access_token } = await signIn("guest")
    for (let i = 0; i < 5; i++) await tool(access_token, "start_session", { prompt: "x" })
    expect(await tool(access_token, "start_session", { prompt: "x" })).toHaveProperty("error")
    expect(await tool(access_token, "start_session", { prompt: "x".repeat(32_001) })).toHaveProperty("error")
  })

  test("revoking ends access, waiting prompts and running sessions", async () => {
    const { access_token } = await signIn("guest")
    const request = await tool(access_token, "start_session", { prompt: "long" })
    const { sessionID } = await share.approve(request.id)
    fake.running.add(sessionID)
    await tool(access_token, "start_session", { prompt: "next" })
    await share.revoke(share.view().grants[0]!.id)
    expect(fake.interrupted).toEqual([sessionID])
    expect(pending()).toEqual([])
    expect((await rpc(access_token, "tools/list", {})).status).toBe(401)
  })

  test("access ends after 24 hours", async () => {
    const { access_token, refresh_token } = await signIn("guest")
    const request = await tool(access_token, "start_session", { prompt: "x" })
    time += DAY + 1
    expect((await rpc(access_token, "tools/list", {})).status).toBe(401)
    expect((await post("/oauth/token", { grant_type: "refresh_token", refresh_token })).status).toBe(400)
    expect(share.approve(request.id)).rejects.toThrow()
    await share.sweep()
    expect(store.state.grants).toEqual([])
  })

  test("sees only final answers to their own prompts", () => {
    const at = { time: { created: 0 } }
    const text = (value: string) => [{ type: "text", text: value }]
    const messages: Message[] = [
      { id: "1", type: "user", text: "mine", ...at },
      { id: "2", type: "assistant", finish: "tool-calls", content: text("reading secrets"), ...at },
      { id: "3", type: "assistant", finish: "stop", content: text("done"), ...at },
      { id: "4", type: "user", text: "host's prompt", ...at },
      { id: "5", type: "assistant", finish: "stop", content: text("host's answer"), ...at },
    ]
    expect(transcript(messages, new Set(["1"]))).toEqual([{ prompt: "mine", reply: "done" }])
    expect(transcript(messages)[0]!.reply).toBe("reading secrets\n\ndone")
  })
})