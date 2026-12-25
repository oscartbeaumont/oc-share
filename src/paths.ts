import { homedir } from "node:os"
import { join } from "node:path"

const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")

export const VERSION = "0.1.0"
export const shareDir = process.env.OC_SHARE_HOME || join(stateHome, "oc-share")
export const stateFile = join(shareDir, "state.json")
export const daemonFile = join(shareDir, "daemon.json")
export const lockFile = join(shareDir, "daemon.lock")
export const daemonLog = join(shareDir, "daemon.log")
export const activityLog = join(shareDir, "activity.jsonl")
export const opencodeServiceFile = join(stateHome, "opencode", "service.json")

export type DaemonInfo = { pid: number; port: number; token: string; version: string }