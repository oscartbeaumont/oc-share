import { spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { daemonFile, daemonLog, shareDir, VERSION, type DaemonInfo } from "./paths.ts"
import type { Status } from "./types.ts"

export class ControlError extends Error {}

function info(): DaemonInfo | undefined {
  try {
    return JSON.parse(readFileSync(daemonFile, "utf8"))
  } catch {
    return
  }
}

/** Calls the helper, or returns undefined when it isn't running. */
export async function control<T>(command: string, input: unknown = {}): Promise<T | undefined> {
  const daemon = info()
  if (!daemon) return
  let response: Response
  try {
    response = await fetch(`http://127.0.0.1:${daemon.port}/${command}`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    if ((error as Error).name === "TimeoutError") throw error
    return
  }
  // Another process may have taken the port of a helper that crashed.
  if (response.status === 401 || response.status === 404) return
  const body = (await response.json()) as T & { error?: string }
  if (!response.ok) throw new ControlError(body.error ?? "The oc-share helper failed")
  return body
}

export async function startDaemon() {
  const running = await control<Status>("status")
  if (running) {
    if (info()?.version === VERSION && running.state !== "error") return
    await control("restart")
    await until(async () => !(await control("status")))
  }
  mkdirSync(shareDir, { recursive: true, mode: 0o700 })
  const log = openSync(daemonLog, "a", 0o600)
  spawn(process.execPath, [fileURLToPath(new URL("./daemon.ts", import.meta.url))], {
    cwd: shareDir,
    detached: true,
    stdio: ["ignore", log, log],
    // Makes OpenCode's own executable act as Bun, so nothing else has to be installed.
    env: { ...process.env, BUN_BE_BUN: "1" },
  }).unref()
  closeSync(log)
  await until(async () => Boolean(await control("status")))
}

async function until(check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new ControlError("The oc-share helper didn't respond. See daemon.log for details.")
}