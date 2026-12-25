import { Plugin } from "@opencode/plugin/tui"
import { basename } from "node:path"
import { pages, visible } from "../gui/visible.ts"
import { ShareRpc } from "./rpc.ts"
import type { RequestView, Role, Status } from "./types.ts"

const POLL = 4000

const left = (expiresAt: number) => {
  const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000))
  if (minutes < 120) return `${minutes}m left`
  return minutes < 2880 ? `${Math.round(minutes / 60)}h left` : `${Math.round(minutes / 1440)}d left`
}

export default Plugin.define({
  id: "oc-share.tui",
  setup(context) {
    const share = context.client.rpc(ShareRpc)
    const { dialog, toast } = context.ui
    const location = () => context.location ?? context.data.location.default()
    const at = () => ({ location: location() })
    const seen = new Set<string>()

    const attempt = async (work: () => Promise<unknown>) => {
      try {
        await work()
      } catch (error) {
        toast.show({ title: "oc-share", message: error instanceof Error ? error.message : "That didn't work", variant: "error" })
      }
    }

    async function review(request: RequestView) {
      const screens = pages(
        `${visible(request.prompt)}\n\nThe agent can read and search this project. Search can reveal .env files, and links can lead outside the project. ${request.name} will see its answer.`,
        50,
        12,
      )
      for (const [index, message] of screens.entries()) {
        const page = screens.length > 1 ? ` (${index + 1} of ${screens.length})` : ""
        await dialog.alert({ title: `${request.name}'s prompt${page}`, message })
      }
      const choice = await dialog.select({
        title: `Run ${request.name}'s prompt in ${basename(request.directory)}?`,
        options: [
          { title: "Dismiss", value: "dismiss", description: "Discard it" },
          { title: "Run once", value: "run", description: `${request.model.providerID}/${request.model.id}` },
          { title: "Read it again", value: "read" },
        ],
      })
      if (choice === "read") return review(request)
      if (choice === "run") {
        await share.approve({ id: request.id }, at())
        toast.show({ title: "oc-share", message: `Running ${request.name}'s prompt`, variant: "success" })
      }
      if (choice === "dismiss") await share.dismiss({ id: request.id }, at())
    }

    async function online() {
      for (let attempt = 0; attempt < 120; attempt++) {
        const status = (await share.status({}, at())) as Status
        if (status.state === "online") return `${status.url}/mcp`
        if (status.state !== "connecting") throw new Error(status.error ?? "Sharing stopped")
        if (attempt === 0)
          toast.show({
            title: "oc-share",
            message: "Getting a public address. The first time can take a minute.",
            variant: "info",
            duration: 10_000,
          })
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      throw new Error("Still connecting. Run /oc-share to try again.")
    }

    async function invite(role: Role) {
      const directory = location()?.directory
      const name =
        role === "guest"
          ? await dialog.prompt({ title: `Who are you inviting to ${basename(directory ?? "this project")}?`, placeholder: "Ada" })
          : undefined
      if (role === "guest" && !name?.trim()) return
      const { code } = await share.invite({ role, name, directory }, at())
      const url = await online()
      await dialog.alert({
        title: `Connect ${name ?? "your agent"}`,
        message: `MCP URL: ${url}\nOne-time code: ${code}\n\nThe code works once, within 10 minutes.${role === "owner" ? "\nIt gives full control of OpenCode on this machine for 30 days." : ""}`,
      })
    }

    async function menu() {
      const status = (await share.status({}, at())) as Status
      const choice = await dialog.select({
        title: status.url ? `oc-share: ${status.url}/mcp` : `oc-share: ${status.error ?? status.state}`,
        options: [
          ...status.requests.map((request) => ({
            title: visible(request.prompt).replace(/\s+/g, " ").slice(0, 60),
            value: `request:${request.id}`,
            description: request.name,
            category: "Waiting for approval",
          })),
          { title: "Connect my own agent", value: "owner", category: "Connect" },
          { title: "Invite a guest to this project", value: "guest", category: "Connect" },
          ...status.grants.map((item) => ({
            title: `Revoke ${item.name}`,
            value: `revoke:${item.id}`,
            description: `${item.role}, ${left(item.expiresAt)}`,
            category: "Access",
          })),
          ...status.invites.map((item) => ({
            title: `Cancel invite for ${item.name}`,
            value: `revoke:${item.id}`,
            description: `${item.role}, ${left(item.expiresAt)}`,
            category: "Access",
          })),
          ...(status.state === "off"
            ? status.grants.length > 0
              ? [{ title: "Turn on", value: "start", category: "Sharing" }]
              : []
            : [{ title: "Stop sharing", value: "stop", category: "Sharing" }]),
        ],
      })
      if (!choice) return
      const [kind, id] = choice.split(":") as [string, string]
      if (kind === "request") return review(status.requests.find((request) => request.id === id)!)
      if (kind === "owner" || kind === "guest") return invite(kind)
      if (kind === "revoke") await share.revoke({ id }, at())
      if (kind === "stop") await share.stop({}, at())
      if (kind === "start") {
        await share.start({}, at())
        await online()
        toast.show({ title: "oc-share", message: "Sharing is on", variant: "success" })
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "oc-share.open",
          title: "Share OpenCode",
          group: "Share",
          palette: true,
          slash: { name: "oc-share" },
          run: () => void attempt(menu),
        },
      ],
    }))

    const timer = setInterval(async () => {
      const status = await share.status({}, at()).catch(() => undefined)
      for (const request of (status as Status | undefined)?.requests ?? []) {
        if (seen.has(request.id)) continue
        seen.add(request.id)
        const message = `${request.name} is waiting for approval. Run /oc-share to review.`
        toast.show({ title: "oc-share", message, variant: "warning", duration: 10_000 })
        void context.attention.notify({ title: "oc-share", message, notification: { when: "blurred" } })
      }
    }, POLL)
    return () => clearInterval(timer)
  },
})