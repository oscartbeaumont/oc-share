import { Plugin } from "@opencode/plugin"
import { control, ControlError, startDaemon } from "./control.ts"
import { ShareRpc } from "./rpc.ts"
import { readState } from "./store.ts"
import type { InviteResult, Status } from "./types.ts"

const off: Status = { state: "off", invites: [], grants: [], requests: [] }

export default Plugin.define({
  id: "oc-share",
  async setup(ctx) {
    const send = async <T>(command: string, input: unknown) => {
      const result = await control<T>(command, input)
      if (!result) throw new ControlError("Sharing is off.")
      return result
    }
    type Fail = { error: (type: "failed", message: string, data: {}) => any }
    const attempt = async <T>(context: Fail, work: () => Promise<T>) => {
      try {
        return await work()
      } catch (error) {
        if (error instanceof ControlError) return context.error("failed", error.message, {})
        throw error
      }
    }

    await ctx.rpc.register(ShareRpc, {
      status: async () => (await control<Status>("status")) ?? off,
      start: async () => {
        await startDaemon()
        return {}
      },
      stop: async () => {
        await control("stop")
        return {}
      },
      invite: (input, context) =>
        attempt(context, () =>
          send<Required<InviteResult>>("invite", { ...input, directory: input.directory ?? ctx.location.directory }),
        ),
      approve: (input, context) => attempt(context, () => send<{ sessionID: string }>("approve", input)),
      dismiss: (input, context) => attempt(context, () => send<{}>("dismiss", input)),
      revoke: (input, context) => attempt(context, () => send<{}>("revoke", input)),
    })

    // Brings sharing back after a reboot or upgrade.
    if (readState()?.enabled) void startDaemon().catch((error) => console.error("[oc-share]", error))
  },
})