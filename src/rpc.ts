import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"

const empty = z.object({})
const id = z.object({ id: z.string() })
const role = z.enum(["owner", "guest"])
const invite = z.object({
  id: z.string(),
  name: z.string(),
  role,
  directory: z.string().optional(),
  expiresAt: z.number(),
})

export const ShareRpc = Rpc.define({
  id: "oc-share",
  methods: {
    status: {
      input: empty,
      output: z.object({
        state: z.enum(["off", "connecting", "online", "error"]),
        url: z.string().optional(),
        error: z.string().optional(),
        invites: z.array(invite),
        grants: z.array(invite.extend({ client: z.string().optional() })),
        requests: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            directory: z.string(),
            sessionID: z.string().optional(),
            prompt: z.string(),
            model: z.object({ providerID: z.string(), id: z.string() }),
            createdAt: z.number(),
          }),
        ),
      }),
    },
    start: { input: empty, output: empty, errors: { failed: empty } },
    stop: { input: empty, output: empty },
    invite: {
      input: z.object({ role, name: z.string().optional(), directory: z.string().optional() }),
      output: z.object({ id: z.string(), code: z.string(), expiresAt: z.number() }),
      errors: { failed: empty },
    },
    approve: { input: id, output: z.object({ sessionID: z.string() }), errors: { failed: empty } },
    dismiss: { input: id, output: empty, errors: { failed: empty } },
    revoke: { input: id, output: empty, errors: { failed: empty } },
  },
  events: {},
})