// Runs outside OpenCode, which unloads idle plugins after an hour and would take the tunnel with them.
import { create, type OpenTunnelConnection } from "@opentunnel/client"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { createApp } from "./app.ts"
import { opencode } from "./opencode.ts"
import { daemonFile, lockFile, shareDir, VERSION, type DaemonInfo } from "./paths.ts"
import { createShare, ShareError } from "./share.ts"
import { openStore } from "./store.ts"
import type { Role, Status } from "./types.ts"

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function lock() {
  mkdirSync(shareDir, { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockFile, String(process.pid), { flag: "wx", mode: 0o600 })
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const pid = Number(readFileSync(lockFile, "utf8"))
      if (pid && alive(pid)) return false
      unlinkSync(lockFile)
    }
  }
  return false
}

if (!lock()) process.exit(0)

const onError = (error: unknown) => console.error(new Date().toISOString(), error)
process.on("unhandledRejection", onError)

const store = openStore()
const share = createShare(store, opencode)
const local = process.env.OC_SHARE_LOCAL === "1"
let connection: Pick<Status, "state" | "url" | "error"> = { state: "connecting" }
let tunnel: OpenTunnelConnection | undefined
const abort = new AbortController()

store.state.enabled = true
store.save()

const app = createApp(share, () => connection.url, onError)
const front = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 120, maxRequestBodySize: 256 * 1024, fetch: app })

const controlToken = randomBytes(32).toString("base64url")
const status = (): Status => ({ ...connection, ...share.view() })

const commands: Record<string, (input: any) => unknown> = {
  status,
  invite: (input: { role: Role; name: string; directory?: string }) => {
    if (connection.state !== "online") throw new ShareError("Sharing isn't online yet.")
    return { ...share.invite(input), url: `${connection.url}/mcp` }
  },
  approve: ({ id }) => share.approve(id),
  dismiss: ({ id }) => share.dismiss(id),
  revoke: ({ id }) => share.revoke(id),
  stop: () => {
    store.state.enabled = false
    store.save()
    store.log("sharing.stopped")
    setTimeout(() => void shutdown(), 50)
  },
  // Restarts for an upgrade keep sharing switched on.
  restart: () => {
    setTimeout(() => void shutdown(), 50)
  },
}

const control = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const given = Buffer.from(request.headers.get("authorization") ?? "")
    const expected = Buffer.from(`Bearer ${controlToken}`)
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return new Response(null, { status: 401 })
    const name = new URL(request.url).pathname.slice(1)
    const command = Object.hasOwn(commands, name) ? commands[name] : undefined
    if (request.method !== "POST" || !command) return new Response(null, { status: 404 })
    try {
      return Response.json((await command(await request.json())) ?? {})
    } catch (error) {
      if (!(error instanceof ShareError)) onError(error)
      const message = error instanceof ShareError ? error.message : "That didn't work. See daemon.log for details."
      return Response.json({ error: message }, { status: 400 })
    }
  },
})

const info: DaemonInfo = { pid: process.pid, port: control.port!, token: controlToken, version: VERSION }
writeFileSync(`${daemonFile}.tmp`, JSON.stringify(info), { mode: 0o600 })
renameSync(`${daemonFile}.tmp`, daemonFile)

const sweeper = setInterval(() => void share.sweep().catch(onError), 30_000)

async function shutdown() {
  clearInterval(sweeper)
  abort.abort()
  await Promise.race([tunnel?.close().catch(onError), Bun.sleep(3000)])
  await front.stop(true)
  for (const file of [daemonFile, lockFile]) {
    try {
      unlinkSync(file)
    } catch {}
  }
  process.exit(0)
}
process.on("SIGTERM", () => void shutdown())
process.on("SIGINT", () => void shutdown())

async function connect() {
  if (local) {
    connection = { state: "online", url: `http://localhost:${front.port}` }
    return
  }
  // Its own profile, so stopping or replacing this address never touches OpenCode remote access.
  tunnel = await create().tunnel.connect({
    profile: "oc-share",
    routes: { "@": `127.0.0.1:${front.port}` },
    signal: abort.signal,
    onEvent(event) {
      if (event.type === "disconnected" || event.type === "reconnecting") connection = { ...connection, state: "connecting" }
      if (event.type === "connected" && connection.url) connection = { state: "online", url: connection.url }
    },
  })
  connection = { state: "online", url: new URL(tunnel.urls["@"]!).origin }
  store.log("sharing.started")
  await tunnel.closed
}

connect().catch((error) => {
  if (abort.signal.aborted) return
  onError(error)
  connection = { state: "error", error: error instanceof Error ? error.message : "The tunnel stopped" }
})