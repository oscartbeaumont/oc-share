import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { visible } from "./visible"

type Access = { id: string; name: string; role: "owner" | "guest"; directory?: string; client?: string; expiresAt: number }
type Request = {
  id: string
  name: string
  directory: string
  sessionID?: string
  prompt: string
  model: { providerID: string; id: string }
}
type Status = {
  state: "off" | "connecting" | "online" | "error"
  url?: string
  error?: string
  invites: Access[]
  grants: Access[]
  requests: Request[]
}

const POLL = 4000
const HEADING = { online: "Sharing is on", connecting: "Connecting…", off: "Share OpenCode", error: "Couldn't connect" }
const DETAIL = {
  online: "",
  connecting: "Getting a public address. The first time can take a minute.",
  off: "Choose who to connect. This gives OpenCode a public address that only they can sign in to.",
  error: "The tunnel stopped.",
}
const basename = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path

function left(expiresAt: number) {
  const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000))
  if (minutes < 120) return `${minutes}m left`
  return minutes < 2880 ? `${Math.round(minutes / 60)}h left` : `${Math.round(minutes / 1440)}d left`
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Dialog = ctx.GetService("Dialog")
  const Toast = ctx.GetService("Toast")
  const Notifications = ctx.GetService("Notifications")
  const System = ctx.GetService("System")
  const Composer = ctx.GetService("Composer")
  const App = ctx.GetService("App")
  const changed = ctx.CreateSignal()

  let status: Status | undefined
  let busy = ""
  let invited: { id: string; code: string; role: "owner" | "guest"; name: string } | undefined
  const seen = new Set<string>()

  async function call<T>(method: string, input: object = {}): Promise<T> {
    const response = await Server.RpcAsync("oc-share", method, input)
    const body = response.json
    if (!response.ok) throw new Error(body?.message ?? response.error ?? "oc-share isn't responding")
    return (body && "output" in body ? body.output : body) as T
  }

  async function refresh() {
    if (!Server.IsLive()) return
    const next = await call<Status>("status").catch(() => undefined)
    if (JSON.stringify(next) === JSON.stringify(status)) return
    if (invited && status?.invites.some((item) => item.id === invited!.id) && !next?.invites.some((item) => item.id === invited!.id)) {
      if (next && next.grants.length > status.grants.length) Toast.Success("Connected", `${next.grants.at(-1)!.name} can now use this OpenCode`)
      invited = undefined
    }
    status = next
    App.SetBadge(next?.requests.length ?? 0)
    for (const request of next?.requests ?? []) {
      if (seen.has(request.id)) continue
      seen.add(request.id)
      const title = `${request.name} wants to run a prompt`
      Notifications.Notify({ id: request.id, title, body: request.prompt.slice(0, 120), sound: true, onClick: open })
      if (!Dialog.IsOpen("main"))
        Toast.Show({ title, description: basename(request.directory), duration: 10, actions: [{ label: "Review", run: open }] })
    }
    changed.Fire()
  }

  const open = () => {
    Dialog.Open("main")
    task.spawn(refresh)
  }

  function act(key: string, work: () => Promise<unknown>) {
    if (busy) return
    busy = key
    changed.Fire()
    task.spawn(async () => {
      try {
        await work()
      } catch (error) {
        Toast.Error("oc-share", error instanceof Error ? error.message : "That didn't work")
      }
      busy = ""
      await refresh()
      changed.Fire()
    })
  }

  async function invite(role: "owner" | "guest") {
    const directory = Composer.Directory()
    let name = "your agent"
    if (role === "guest") {
      if (!directory) throw new Error("Open the project you want to share first")
      const answer = await Dialog.PromptAsync({
        title: `Who are you inviting to ${basename(directory)}?`,
        body: "You approve each prompt they send. Their agent can read this project, and access lasts 24 hours.",
        placeholder: "Ada",
        confirmLabel: "Create invite",
      })
      open()
      if (!answer?.trim()) return
      name = answer.trim()
    }
    const result = await call<{ id: string; code: string }>("invite", {
      role,
      name: role === "guest" ? name : undefined,
      directory: directory || undefined,
    })
    invited = { ...result, role, name }
  }

  function inviteCard(view: View, url: string) {
    const { code, role, name } = invited!
    return ui.col({ key: "invite", w: "full", pad: 12, gap: 8, border: "border-weak", borderWidth: 1, radius: 8 }, [
      ui.text(`Connect ${name}`, { weight: "semibold", wrap: true }),
      ui.text(url ? `Add ${url} as a remote MCP server, then sign in with this code:` : "Your sign-in code:", {
        size: 12,
        color: "text-weak",
        wrap: true,
      }),
      ui.text(code, { size: 18, mono: true, selectable: true }),
      ui.text(
        `Works once, within 10 minutes. ${role === "owner" ? "Gives full control of OpenCode on this machine for 30 days." : `Only send it to ${name}.`}`,
        { size: 12, color: "text-weak", wrap: true },
      ),
      ui.row({ gap: 8 }, [
        ui.button({
          key: "copy-invite",
          text: url ? "Copy URL and code" : "Getting the URL…",
          variant: "primary",
          loading: !url,
          onPress: view.Handler(() => {
            System.CopyText(`MCP URL: ${url}\nOne-time code: ${code}`)
            Toast.Success("Copied")
          }),
        }),
      ]),
    ])
  }

  function requestCard(view: View, request: Request) {
    return ui.col({ key: request.id, w: "full", pad: 12, gap: 8, border: "border-weak", borderWidth: 1, radius: 8 }, [
      ui.text(`${request.name} wants to run a prompt`, { weight: "semibold", wrap: true }),
      ui.text(
        `${request.sessionID ? "Follow-up" : "New session"} in ${request.directory} with ${request.model.providerID}/${request.model.id}`,
        { size: 12, color: "text-weak", wrap: true },
      ),
      ui.text(visible(request.prompt), { selectable: true, wrap: true }),
      ui.text(
        `The agent can read and search this project. Search can reveal .env files, and links can lead outside the project. ${request.name} will see its answer.`,
        { size: 12, color: "text-weak", wrap: true },
      ),
      ui.row({ gap: 8 }, [
        ui.button({
          key: `run-${request.id}`,
          text: "Run once",
          variant: "primary",
          loading: busy === request.id,
          disabled: Boolean(busy),
          onPress: view.Handler(() => act(request.id, () => call("approve", { id: request.id }))),
        }),
        ui.button({
          key: `dismiss-${request.id}`,
          text: "Dismiss",
          disabled: Boolean(busy),
          onPress: view.Handler(() => act(`dismiss-${request.id}`, () => call("dismiss", { id: request.id }))),
        }),
      ]),
    ])
  }

  function accessRow(view: View, item: Access, unused: boolean) {
    const scope = item.role === "owner" ? "Full access" : `Guest in ${basename(item.directory ?? "")}`
    const detail = [scope, unused ? "code not used yet" : item.client, left(item.expiresAt)].filter(Boolean).join(" · ")
    return ui.row({ key: item.id, w: "full", gap: 12, align: "center" }, [
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [ui.text(item.name, { wrap: true }), ui.text(detail, { size: 12, color: "text-weak", wrap: true })]),
      ui.button({
        key: `revoke-${item.id}`,
        text: unused ? "Cancel" : "Revoke",
        label: `${unused ? "Cancel invite for" : "Revoke"} ${item.name}`,
        size: "small",
        disabled: Boolean(busy),
        onPress: view.Handler(() => act(item.id, () => call("revoke", { id: item.id }))),
      }),
    ])
  }

  ctx.AddDialog({
    id: "main",
    title: "Share OpenCode",
    size: "normal",
    render: (view) =>
      view.Memo("main", `${changed.Version()}`, () => {
        const state = status?.state ?? "off"
        const online = state === "online"
        const url = online ? `${status!.url}/mcp` : ""
        const access = [
          ...(status?.grants ?? []).map((item) => accessRow(view, item, false)),
          ...(status?.invites ?? []).map((item) => accessRow(view, item, true)),
        ]
        return ui.col({ w: "full", pad: 16, gap: 16 }, [
          ui.row({ w: "full", gap: 12, align: "center" }, [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
              ui.text(HEADING[state], { weight: "semibold" }),
              ui.text(url || status?.error || DETAIL[state], {
                size: 12,
                color: "text-weak",
                selectable: true,
                wrap: true,
              }),
            ]),
            online &&
              ui.button({
                key: "copy",
                text: "Copy URL",
                size: "small",
                onPress: view.Handler(() => {
                  System.CopyText(url)
                  Toast.Success("MCP URL copied")
                }),
              }),
            state === "error" || (state === "off" && access.length > 0)
              ? ui.button({
                  key: "start",
                  text: state === "error" ? "Try again" : "Turn on",
                  size: "small",
                  loading: busy === "start",
                  disabled: Boolean(busy),
                  onPress: view.Handler(() => act("start", () => call("start"))),
                })
              : state !== "off" &&
                ui.button({
                  key: "stop",
                  text: "Stop sharing",
                  size: "small",
                  loading: busy === "stop",
                  disabled: Boolean(busy),
                  onPress: view.Handler(() => act("stop", () => call("stop"))),
                }),
          ]),
          ...(status?.requests ?? []).map((request) => requestCard(view, request)),
          invited && inviteCard(view, url),
          ui.row({ gap: 8 }, [
            ui.button({
              key: "owner",
              text: "Connect my own agent",
              loading: busy === "owner",
              disabled: Boolean(busy),
              onPress: view.Handler(() => act("owner", () => invite("owner"))),
            }),
            ui.button({
              key: "guest",
              text: "Invite a guest",
              loading: busy === "guest",
              disabled: Boolean(busy),
              onPress: view.Handler(() => act("guest", () => invite("guest"))),
            }),
          ]),
          access.length > 0 && ui.col({ w: "full", gap: 10 }, [ui.text("Access", { weight: "semibold" }), ...access]),
        ])
      }),
  })

  ctx.AddSlot({
    id: "open",
    at: "session.header",
    render: (view) =>
      view.Memo("open", `${changed.Version()}`, () => {
        const waiting = status?.requests.length ?? 0
        return ui.button({
          key: "open",
          icon: "share",
          text: waiting ? `Share (${waiting})` : "Share",
          label: waiting ? `Share OpenCode, ${waiting} waiting for approval` : "Share OpenCode",
          variant: "ghost",
          size: "small",
          onPress: view.Handler(open),
        })
      }),
  })
  ctx.AddCommand({ id: "open", title: "Share OpenCode", slash: { name: "oc-share" }, run: open })

  task.spawn(refresh)
  const timer = setInterval(() => task.spawn(refresh), POLL)
  return () => clearInterval(timer)
})