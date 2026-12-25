import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import type { Share } from "./share.ts"
import { hash, token, type Grant } from "./store.ts"

const ACCESS_TTL = 60 * 60_000
const CODE_TTL = 60_000
const FORM_TTL = 10 * 60_000
const MAX_FAILURES = 10
const FAILURE_WINDOW = 60_000

type Client = { redirects: string[]; name: string }
type Authorization = { client: string; redirect: string; challenge: string; state?: string; expires: number }

const oauthError = (error: string, description: string, status = 400) =>
  Response.json({ error, error_description: description }, { status, headers: { "cache-control": "no-store" } })

const escape = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)

/** Web pages must use HTTPS. Native apps may use loopback or their own scheme, such as `cursor://`. */
export function validRedirect(value: string) {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  if (url.hash || url.username || url.password) return false
  if (url.protocol === "https:") return true
  if (url.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  return !["javascript:", "data:", "blob:", "file:", "about:", "vbscript:", "ws:", "wss:", "ftp:"].includes(url.protocol)
}

export function createAuth(share: Share, issuer: () => string, now = Date.now) {
  const { store } = share
  const codes = new Map<string, Authorization & { grantID: string }>()
  let failures: number[] = []

  // Registration is stateless: the client ID carries its own signed details, so strangers can't fill the disk.
  const sign = (kind: string, value: unknown) => {
    const body = Buffer.from(JSON.stringify(value)).toString("base64url")
    return `${body}.${createHmac("sha256", store.state.secret).update(`${kind}.${body}`).digest("base64url")}`
  }
  const verify = <T>(kind: string, signed: string): T | undefined => {
    const [body, signature] = signed.split(".")
    if (!body || !signature) return
    const expected = createHmac("sha256", store.state.secret).update(`${kind}.${body}`).digest()
    const actual = Buffer.from(signature, "base64url")
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return
    return JSON.parse(Buffer.from(body, "base64url").toString())
  }

  const resource = () => `${issuer()}/mcp`

  function page(title: string, body: string, status = 200, redirect?: string) {
    const target = redirect ? new URL(redirect) : undefined
    const formAction = target ? (target.origin === "null" ? target.protocol : target.origin) : ""
    return new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>
:root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif}
body{display:grid;min-height:100dvh;place-items:center;margin:0;padding:1rem;box-sizing:border-box}
main{width:min(26rem,100%)}h1{font-size:1.4rem;text-wrap:balance}
label{display:block;font-weight:600}
input,button{box-sizing:border-box;width:100%;font:inherit;padding:.7rem;border-radius:.5rem;border:1px solid GrayText}
input{margin:.4rem 0 1rem;letter-spacing:.08em;text-transform:uppercase}
button{border:0;background:light-dark(#111,#eee);color:light-dark(#fff,#111);font-weight:600;cursor:pointer}
[role=alert]{color:light-dark(#b00020,#ff8a8a)}code{overflow-wrap:anywhere}
</style></head><body><main>${body}</main></body></html>`,
      {
        status,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
        },
      },
    )
  }

  function form(authorization: Authorization, error?: string, status = 200) {
    const client = verify<Client>("client", authorization.client)!
    return page(
      "Connect to OpenCode",
      `<h1>Connect to OpenCode</h1>
<p><strong>${escape(client.name)}</strong> wants to send prompts to this computer. It will return to <code>${escape(new URL(authorization.redirect).host || new URL(authorization.redirect).protocol)}</code>.</p>
<p>Only continue if you just started this yourself.</p>
${error ? `<p role="alert">${escape(error)}</p>` : ""}
<form method="post" action="/oauth/authorize">
<input type="hidden" name="request" value="${escape(sign("form", authorization))}">
<label for="code">One-time code</label>
<input id="code" name="code" required autofocus autocomplete="one-time-code" autocapitalize="characters" spellcheck="false">
<button>Connect</button></form>`,
      status,
      authorization.redirect,
    )
  }

  function authorize(url: URL) {
    const query = url.searchParams
    const client = verify<Client>("client", query.get("client_id") ?? "")
    const redirect = query.get("redirect_uri") ?? ""
    // Without a trusted redirect the error has to be shown here, not sent onwards.
    if (!client || !client.redirects.includes(redirect))
      return page("Can't connect", "<h1>Can't connect</h1><p>This sign-in link isn't valid. Start again from your app.</p>", 400)
    const fail = (error: string) => {
      const target = new URL(redirect)
      target.searchParams.set("error", error)
      if (query.has("state")) target.searchParams.set("state", query.get("state")!)
      return Response.redirect(target.href, 302)
    }
    if (query.get("response_type") !== "code") return fail("unsupported_response_type")
    if (query.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(query.get("code_challenge") ?? ""))
      return fail("invalid_request")
    if (query.has("resource") && query.get("resource")!.replace(/\/$/, "") !== resource()) return fail("invalid_target")
    return form({
      client: query.get("client_id")!,
      redirect,
      challenge: query.get("code_challenge")!,
      state: query.get("state") ?? undefined,
      expires: now() + FORM_TTL,
    })
  }

  async function submit(request: Request) {
    const body = new URLSearchParams(await request.text())
    const authorization = verify<Authorization>("form", body.get("request") ?? "")
    if (!authorization || authorization.expires < now())
      return page("Sign-in expired", "<h1>Sign-in expired</h1><p>Start again from your app.</p>", 400)
    failures = failures.filter((time) => time > now() - FAILURE_WINDOW)
    if (failures.length >= MAX_FAILURES) return form(authorization, "Too many attempts. Wait a minute, then try again.", 429)
    const client = verify<Client>("client", authorization.client)!
    const grant = share.redeem(body.get("code") ?? "", client.name)
    if (!grant) {
      failures.push(now())
      store.log("signin.failed")
      return form(authorization, "That code is wrong, already used or expired.", 400)
    }
    const code = token("code")
    for (const [key, value] of codes) if (value.expires < now()) codes.delete(key)
    codes.set(hash(code), { ...authorization, grantID: grant.id, expires: now() + CODE_TTL })
    const target = new URL(authorization.redirect)
    target.searchParams.set("code", code)
    target.searchParams.set("iss", issuer())
    if (authorization.state !== undefined) target.searchParams.set("state", authorization.state)
    return new Response(null, { status: 303, headers: { location: target.href, "cache-control": "no-store" } })
  }

  function issue(grant: Grant) {
    const access = token("oca")
    const refresh = token("ocr")
    const expiresAt = Math.min(now() + ACCESS_TTL, grant.expiresAt)
    if (grant.refreshHash) grant.usedRefreshHashes.push(grant.refreshHash)
    grant.access = { hash: hash(access), expiresAt }
    grant.refreshHash = hash(refresh)
    store.save()
    return Response.json(
      {
        access_token: access,
        token_type: "Bearer",
        expires_in: Math.floor((expiresAt - now()) / 1000),
        refresh_token: refresh,
        scope: grant.role,
      },
      { headers: { "cache-control": "no-store" } },
    )
  }

  async function exchange(request: Request) {
    const body = new URLSearchParams(await request.text())
    if (body.has("resource") && body.get("resource")!.replace(/\/$/, "") !== resource())
      return oauthError("invalid_target", "Unknown resource")
    if (body.get("grant_type") === "authorization_code") {
      const key = hash(body.get("code") ?? "")
      const code = codes.get(key)
      codes.delete(key)
      const challenge = createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url")
      const grant = code && share.grant(code.grantID)
      if (
        !code ||
        !grant ||
        code.expires < now() ||
        code.client !== body.get("client_id") ||
        code.redirect !== body.get("redirect_uri") ||
        code.challenge !== challenge
      ) {
        if (grant) await share.revoke(grant.id)
        return oauthError("invalid_grant", "The code is invalid or expired")
      }
      return issue(grant)
    }
    if (body.get("grant_type") === "refresh_token") {
      const refreshHash = hash(body.get("refresh_token") ?? "")
      const grant = store.state.grants.find(
        (item) => item.refreshHash === refreshHash || item.usedRefreshHashes.includes(refreshHash),
      )
      if (!grant || !share.grant(grant.id)) return oauthError("invalid_grant", "The refresh token is invalid or expired")
      if (grant.refreshHash !== refreshHash) {
        // A replaced token came back, so one of its two holders is not the client.
        store.log("refresh.reused", { grant: grant.id, name: grant.name })
        await share.revoke(grant.id)
        return oauthError("invalid_grant", "The refresh token was already used")
      }
      return issue(grant)
    }
    return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token")
  }

  async function register(request: Request) {
    const body = (await request.json().catch(() => undefined)) as Record<string, unknown> | undefined
    const redirects = body?.redirect_uris
    if (
      !Array.isArray(redirects) ||
      redirects.length === 0 ||
      redirects.length > 10 ||
      !redirects.every((item) => typeof item === "string" && item.length < 500 && validRedirect(item))
    )
      return oauthError("invalid_redirect_uri", "Use HTTPS, loopback or app-scheme redirect URIs")
    const name = typeof body?.client_name === "string" ? body.client_name.slice(0, 80) : "An app"
    return Response.json(
      {
        client_id: sign("client", { redirects, name } satisfies Client),
        client_name: name,
        redirect_uris: redirects,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
      { status: 201, headers: { "cache-control": "no-store" } },
    )
  }

  return {
    /** The grant behind a request's bearer token. */
    authenticate(request: Request) {
      const bearer = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1]
      if (!bearer) return
      const accessHash = hash(bearer)
      const grant = store.state.grants.find((item) => item.access?.hash === accessHash)
      return grant && grant.access!.expiresAt > now() ? share.grant(grant.id) : undefined
    },

    challenge: () =>
      new Response("Sign in to use this MCP server.", {
        status: 401,
        headers: {
          "www-authenticate": `Bearer resource_metadata="${issuer()}/.well-known/oauth-protected-resource/mcp"`,
        },
      }),

    async handle(request: Request): Promise<Response | undefined> {
      const url = new URL(request.url)
      switch (`${request.method} ${url.pathname}`) {
        case "GET /.well-known/oauth-protected-resource":
        case "GET /.well-known/oauth-protected-resource/mcp":
          return Response.json({
            resource: resource(),
            authorization_servers: [issuer()],
            bearer_methods_supported: ["header"],
          })
        case "GET /.well-known/oauth-authorization-server":
          return Response.json({
            issuer: issuer(),
            authorization_endpoint: `${issuer()}/oauth/authorize`,
            token_endpoint: `${issuer()}/oauth/token`,
            registration_endpoint: `${issuer()}/oauth/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
            authorization_response_iss_parameter_supported: true,
          })
        case "POST /oauth/register":
          return register(request)
        case "GET /oauth/authorize":
          return authorize(url)
        case "POST /oauth/authorize":
          return submit(request)
        case "POST /oauth/token":
          return exchange(request)
      }
    },
  }
}