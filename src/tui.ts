import { Plugin } from "@opencode/plugin/tui"
import { basename } from "node:path"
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
      const choice = await dialog.select({
        title: `${request.name} wants to run a prompt`,
        options: [
          { title: "Read the full prompt", value: "read", description: `${request.prompt.length} characters` },
          {
            title: "Run once",
            value: "run",
            description: `${basename(request.directory)}, ${request.model.providerID}/${request.model.id}`,
          },
          { title: "Dismiss", value: "dismiss", description: "Discard it" },
        ],
      })
      if (choice === "read") {
        await dialog.alert({
          title: `${request.name} in ${request.directory}`,
          message: `${request.prompt}\n\nThe agent can read and search this project, including .env files found by search. ${request.name} will see its answer.`,
        })
        return review(request)
      }
      if (choice === "run") {
        await share.approve({ id: request.id }, at())
        toast.show({ title: "oc-share", message: `Running ${request.name}'s prompt`, variant: "success" })
      }
      if (choice === "dismiss") await share.dismiss({ id: request.id }, at())
    }

    async function invite(role: Role) {
      const directory = location()?.directory
      const name = await dialog.prompt({
        title: role === "owner" ? "Name this agent" : `Invite a guest to ${basename(directory ?? "this project")}`,
        placeholder: role === "owner" ? "Claude on my laptop" : "Ada",
      })
      if (!name) return
      const result = await share.invite({ role, name, directory }, at())
      await dialog.alert({
        title: `Connect ${name}`,
        message: `MCP URL: ${result.url}\nOne-time code: ${result.code}\n\nThe code works once and expires in 10 minutes.${role === "owner" ? "\nIt gives full control of OpenCode on this machine." : ""}`,
      })
    }

    async function menu() {
      const status = (await share.status({}, at())) as Status
      const online = status.state === "online"
      const choice = await dialog.select({
        title: status.url ? `oc-share: ${status.url}/mcp` : `oc-share: ${status.error ?? status.state}`,
        options: [
          ...status.requests.map((request) => ({
            title: request.prompt.replace(/\s+/g, " ").slice(0, 60),
            value: `request:${request.id}`,
            description: request.name,
            category: "Waiting for approval",
          })),
          { title: "Connect my own agent", value: "owner", disabled: !online, category: "Invite" },
          { title: "Invite a guest to this project", value: "guest", disabled: !online, category: "Invite" },
          ...[...status.grants, ...status.invites].map((item) => ({
            title: `Revoke ${item.name}`,
            value: `revoke:${item.id}`,
            description: `${item.role}, ${left(item.expiresAt)}`,
            category: "Access",
          })),
          status.state === "off"
            ? { title: "Start sharing", value: "start", category: "Sharing" }
            : { title: "Stop sharing", value: "stop", category: "Sharing" },
        ],
      })
      if (!choice) return
      const [kind, id] = choice.split(":") as [string, string]
      if (kind === "request") return review(status.requests.find((request) => request.id === id)!)
      if (kind === "owner" || kind === "guest") return invite(kind)
      if (kind === "revoke") await share.revoke({ id }, at())
      if (kind === "stop") await share.stop({}, at())
      if (kind === "start") {
        const confirmed = await dialog.confirm({
          title: "Start sharing?",
          message: "This gives OpenCode a public address. Only people and agents you invite can sign in.",
          label: { confirm: "Start", cancel: "Cancel" },
        })
        if (!confirmed) return
        await share.start({}, at())
        toast.show({ title: "oc-share", message: "Connecting. The first time takes about a minute.", variant: "info" })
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