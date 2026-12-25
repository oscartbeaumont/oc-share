export type Role = "owner" | "guest"
export type Model = { providerID: string; id: string }

export type RequestStatus = "pending" | "starting" | "approved" | "dismissed" | "failed"

export type InviteView = { id: string; name: string; role: Role; directory?: string; expiresAt: number }
export type GrantView = InviteView & { client?: string }
export type RequestView = {
  id: string
  name: string
  directory: string
  sessionID?: string
  prompt: string
  model: Model
  createdAt: number
}

export type Status = {
  state: "off" | "connecting" | "online" | "error"
  url?: string
  error?: string
  invites: InviteView[]
  grants: GrantView[]
  requests: RequestView[]
}

export type InviteResult = { code: string; url?: string; expiresAt: number }