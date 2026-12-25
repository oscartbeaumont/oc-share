import { createAuth } from "./auth.ts"
import { createMcp } from "./mcp.ts"
import type { Share } from "./share.ts"

/** The only HTTP surface the tunnel exposes: sign-in and MCP. */
export function createApp(share: Share, issuer: () => string | undefined, onError: (error: unknown) => void, now = Date.now) {
  const auth = createAuth(share, () => issuer()!, now)
  const mcp = createMcp(share, onError)

  async function route(request: Request) {
    const origin = issuer()
    if (!origin || request.headers.get("host") !== new URL(origin).host) return new Response("Not found", { status: 404 })
    if (new URL(request.url).pathname === "/mcp") {
      const grant = auth.authenticate(request)
      return grant ? mcp(request, grant) : auth.challenge()
    }
    return (await auth.handle(request)) ?? new Response("Not found", { status: 404 })
  }

  return async (request: Request) => {
    const response = await route(request).catch((error) => {
      onError(error)
      return new Response("Something went wrong", { status: 500 })
    })
    response.headers.set("x-content-type-options", "nosniff")
    response.headers.set("referrer-policy", "no-referrer")
    return response
  }
}