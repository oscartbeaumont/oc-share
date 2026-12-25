import { createMcpHandler, McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"
import { VERSION } from "./paths.ts"
import { ShareError, type Share } from "./share.ts"
import type { Grant } from "./store.ts"

const instructions = {
  owner: "Prompts run straight away on the owner's machine. Use start_session, then wait until it finishes.",
  guest:
    "Every prompt waits for the machine's owner to approve it. After start_session or send_prompt, call wait with the returned ID. The agent can only read and search one project.",
}

export function createMcp(share: Share, onError: (error: unknown) => void) {
  function server(grant: Grant) {
    const mcp = new McpServer({ name: "oc-share", version: VERSION }, { instructions: instructions[grant.role] })
    const run = async (work: () => Promise<unknown>) => {
      try {
        return { content: [{ type: "text" as const, text: JSON.stringify(await work(), null, 2) }] }
      } catch (error) {
        if (!(error instanceof ShareError)) onError(error)
        const text = error instanceof ShareError ? error.message : "OpenCode couldn't complete that."
        return { isError: true, content: [{ type: "text" as const, text }] }
      }
    }
    const id = z.string().max(100).describe("A session or request ID")
    const prompt = z.string().describe("What the agent should do")

    mcp.registerTool(
      "list_projects",
      { description: "List the projects you can use.", annotations: { readOnlyHint: true }, inputSchema: z.object({}) },
      () => run(() => share.listProjects(grant)),
    )
    if (grant.role === "owner") {
      mcp.registerTool(
        "list_sessions",
        {
          description: "List the 20 most recent sessions.",
          annotations: { readOnlyHint: true },
          inputSchema: z.object({ directory: z.string().optional().describe("Only sessions in this project") }),
        },
        ({ directory }) => run(() => share.listSessions(grant, directory)),
      )
      mcp.registerTool(
        "start_session",
        {
          description: "Start a session with a prompt. Returns its ID right away; call wait for the answer.",
          inputSchema: z.object({
            prompt,
            directory: z.string().describe("A project directory from list_projects"),
            title: z.string().max(200).optional(),
            agent: z.string().optional().describe("An OpenCode agent, such as build or plan"),
            model: z.object({ providerID: z.string(), id: z.string() }).optional(),
          }),
        },
        (input) => run(() => share.startSession(grant, input)),
      )
    } else {
      mcp.registerTool(
        "list_sessions",
        {
          description: "List the sessions you started.",
          annotations: { readOnlyHint: true },
          inputSchema: z.object({}),
        },
        () => run(() => share.listSessions(grant)),
      )
      mcp.registerTool(
        "start_session",
        {
          description: "Ask to start a session. The owner must approve the prompt before it runs.",
          inputSchema: z.object({ prompt, title: z.string().max(200).optional() }),
        },
        (input) => run(() => share.startSession(grant, input)),
      )
    }
    mcp.registerTool(
      "send_prompt",
      { description: "Send a follow-up prompt to a session.", inputSchema: z.object({ id, prompt }) },
      (input) => run(() => share.sendPrompt(grant, input.id, input.prompt)),
    )
    mcp.registerTool(
      "wait",
      {
        description: "Wait for a session to finish or a request to be approved. Call it again if it is still running.",
        annotations: { readOnlyHint: true },
        inputSchema: z.object({ id, seconds: z.number().min(0).max(50).default(20) }),
      },
      (input, context) => run(() => share.wait(grant, input.id, input.seconds, context.mcpReq.signal)),
    )
    mcp.registerTool(
      "read_session",
      {
        description: "Read the prompts and answers in a session.",
        annotations: { readOnlyHint: true },
        inputSchema: z.object({ id }),
      },
      (input) => run(() => share.read(grant, input.id)),
    )
    mcp.registerTool(
      "stop_session",
      { description: "Stop a running session, or withdraw a waiting request.", inputSchema: z.object({ id }) },
      (input) => run(() => share.stop(grant, input.id)),
    )
    return mcp
  }

  return (request: Request, grant: Grant) => {
    const handler = createMcpHandler(() => server(grant), { onerror: onError, maxRequestBodySize: 256 * 1024 })
    return handler.fetch(request)
  }
}