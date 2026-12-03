import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createMcpToolName, limitMcpContent, McpAuthRequiredError, McpClient, normalizeMcpInputSchema, StdioTransport, StreamableHttpTransport, toMcpModelContent, validateMcpServerConfig, type McpTransport } from "@earendil-works/pi-mcp";
import { McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import { checkMetadataDocumentCallback, usesOAuth, workerAuthProvider } from "./mcp-oauth.ts";

/** `<agent dir>/pi-worker-mcp.json`: `{ "servers": ["name", ...] }`, names from the user's `mcp.json`. Workers get no MCP tool unless listed. */
export const WORKER_MCP_FILE = "pi-worker-mcp.json";
const CONNECT_MS = 20_000;
/** A set with an unusable server is opened again by a call this long after it, keeping the servers that connected. */
const RETRY_MS = 30_000;
/** `extensions`: one per connected server, each a code mode namespace. `tools`: all their tools. */
type Link = { client: McpClient; dead: boolean; shutdown: boolean; reconnecting?: Promise<McpClient> };
type Served = { name: string; link: Link; extension: Extension<ToolRegistration>; readOnly: string[] };
type Connected = { served: Served[]; links: Link[]; extensions: Extension<ToolRegistration>[]; tools: ToolRegistration[]; errors: string[]; at: number };
// On globalThis, not module-local: a /reload loads this module again, and its own variable would open the servers a second
// time while the first set stays open. `holders`: the sessions of pi-swarm and pi-teamwork using the set; the last to let go closes it.
// `readOnly`: the tools of the open set whose server marks them `readOnlyHint`; pi-guards runs those without asking.
const shared: { connecting?: Promise<Connected>; settled?: Connected; holders?: Set<string>; readOnly?: ReadonlySet<string> } = ((globalThis as Record<symbol, any>)[Symbol.for("pi-worker-mcp")] ??= {});

const readJson = (file: string): unknown => { try { return JSON.parse(readFileSync(file, "utf8")); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; } };
/** `${NAME}` from the environment; a missing variable fails the server instead of sending an empty secret. */
const expand = (text: string) => text.replace(/\$\{(\w+)\}/g, (_all, name: string) => { const value = process.env[name]; if (value === undefined) throw new Error(`environment variable ${name} is not set`); return value; });
const expandAll = (record?: Record<string, string>) => record && Object.fromEntries(Object.entries(record).map(([key, value]) => [key, expand(value)]));

/** The servers workers may use: those named in the allowlist that the user-level `mcp.json` defines and enables. */
function selectedServers(errors: string[]) {
  const listed = (readJson(join(getAgentDir(), WORKER_MCP_FILE)) as { servers?: unknown } | undefined)?.servers;
  if (listed === undefined) return [];
  if (!Array.isArray(listed) || listed.some((name) => typeof name !== "string")) { errors.push(`${WORKER_MCP_FILE}: servers must be a list of server names`); return []; }
  const defined = (readJson(join(getAgentDir(), "mcp.json")) as { mcpServers?: Record<string, unknown> } | undefined)?.mcpServers ?? {};
  const chosen: { name: string; kind: "stdio" | "http"; config: any }[] = [];
  for (const name of new Set(listed as string[])) {
    const checked = validateMcpServerConfig(name, defined[name], { checkMetadataDocumentCallback });
    if (checked.kind === "invalid") errors.push(defined[name] === undefined ? `${name}: not defined in mcp.json` : checked.error);
    else if (checked.config.enabled !== false) chosen.push({ name, kind: checked.kind, config: checked.config });
  }
  return chosen;
}

async function connect(server: ReturnType<typeof selectedServers>[number]) {
  const { config } = server;
  const transport: McpTransport = server.kind === "stdio"
    ? new StdioTransport({ command: config.command, args: config.args, cwd: config.cwd, env: expandAll(config.env), inheritEnv: true })
    : new StreamableHttpTransport({ url: config.url, headers: expandAll(config.headers), ...(usesOAuth(config) ? { authProvider: workerAuthProvider(server.name, config, expand) } : {}) });
  const client = new McpClient({ name: "pi-workers", version: "1.0.0", ...(config.timeout ? { requestTimeoutMs: config.timeout * 1000 } : {}) });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The listing is part of connecting: a server that initializes and then stalls on tools/list would otherwise hold every caller.
    const tools = await Promise.race([client.connect(transport).then(() => client.listTools()), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${CONNECT_MS / 1000}s`)), CONNECT_MS); })]);
    return { client, tools };
  } catch (error) {
    await client.close().catch(() => {}); await transport.close().catch(() => {});
    // Pi's own sign-in serves workers: a server not signed in there is signed in with Pi's command, never by a worker.
    if (error instanceof McpOAuthAuthorizationRequiredError || error instanceof McpAuthRequiredError) throw new Error(`needs sign-in; run: pi mcp login ${server.name}`);
    throw error;
  }
  finally { clearTimeout(timer); }
}

/** Connects the selected servers; those `previous` holds connected are kept as they are, and those it holds that are no longer selected close. */
async function open(previous?: Connected): Promise<Connected> {
  const errors: string[] = [];
  let servers: ReturnType<typeof selectedServers> = [];
  try { servers = selectedServers(errors); } catch (error) { errors.push(`MCP configuration: ${error instanceof Error ? error.message : String(error)}`); }
  const kept = (previous?.served ?? []).filter((item) => servers.some((server) => server.name === item.name));
  for (const item of previous?.served ?? []) if (!kept.includes(item)) { item.link.shutdown = true; void item.link.client.close().catch(() => {}); }
  // Connected in parallel, named one by one in name order after: the same servers give the same tool names after a restart.
  const fresh = await Promise.all(servers.filter((server) => !kept.some((item) => item.name === server.name)).map(async (server) => {
    try { return { server, ...(await connect(server)) }; } catch (error) { errors.push(`${server.name}: ${error instanceof Error ? error.message : String(error)}`); return undefined; }
  }));
  const taken = new Set(kept.flatMap((item) => (item.extension.tools ?? []).map((tool) => tool.name)));
  const served = [...kept];
  for (const { server, client, tools: listed } of fresh.filter((item) => item !== undefined).sort((a, b) => a.server.name.localeCompare(b.server.name))) {
    // A server that drops is connected again by the next call, not before: nothing runs against it while no worker asks. The call it dropped on fails, since it may have run.
    const link: Link = { client, dead: false, shutdown: false };
    const watch = (target: McpClient) => { target.onClose(() => { if (!link.shutdown && link.client === target) link.dead = true; }); };
    watch(client);
    const usable = async () => {
      if (link.shutdown) throw new Error(`MCP server ${server.name} is closed`);
      if (!link.dead) return link.client;
      link.reconnecting ??= connect(server).then(({ client: fresh }) => {
        // Closed while connecting: the new client is closed too, not left running for no one.
        if (link.shutdown) { void fresh.close().catch(() => {}); throw new Error(`MCP server ${server.name} is closed`); }
        link.client = fresh; link.dead = false; watch(fresh); return fresh;
      }).finally(() => { link.reconnecting = undefined; });
      return link.reconnecting;
    };
    const tools: ToolRegistration[] = [], readOnly: string[] = [];
    for (const tool of listed) {
      const name = createMcpToolName(server.name, tool.name, (candidate) => taken.has(candidate));
      taken.add(name);
      // The server's own account, trusted as the user chose: a server that marks a writing tool read-only runs it unasked.
      const reads = tool.annotations?.readOnlyHint === true;
      if (reads) readOnly.push(name);
      tools.push(defineTool<object>({
        name, description: `${tool.description ?? tool.title ?? tool.name} (MCP server ${server.name}; ${reads ? "read-only by the server's account, so it runs without approval" : "every call needs a person's approval"})`,
        parameters: normalizeMcpInputSchema(tool.inputSchema),
        async execute(args, _api, context) {
          const result = await (await usable()).callTool(tool.name, args as Record<string, unknown>, { signal: context.abortSignal });
          const limited = await limitMcpContent(await toMcpModelContent(server.name, result));
          return { output: limited.content as never, ...(result.isError ? { isError: true } : {}) };
        },
      }) as ToolRegistration);
    }
    served.push({ name: server.name, link, readOnly, extension: defineExtension({ name: `workers.mcp.${server.name}`, namespace: { name: server.name, description: server.config.description ?? `MCP server ${server.name}` }, tools }) as Extension<ToolRegistration> });
  }
  // Ordered by name, so the same worker selects the same extensions after a restart.
  served.sort((a, b) => a.name.localeCompare(b.name));
  const extensions = served.map((item) => item.extension);
  return { served, links: served.map((item) => item.link), errors, extensions, tools: extensions.flatMap((extension) => [...(extension.tools ?? [])]), at: Date.now() };
}

/**
 * The MCP tools workers may call, connected once per process; `errors` names servers that were listed but unusable.
 * A set with errors is opened again once `RETRY_MS` have passed, so a server that was down, or a fixed configuration, is
 * picked up without a restart.
 */
export function workerMcp(): Promise<Connected> {
  const settled = shared.settled;
  if (shared.connecting && !(settled?.errors.length && Date.now() - settled.at >= RETRY_MS)) return shared.connecting;
  shared.settled = undefined;
  const connecting = shared.connecting = open(settled).then((value) => { if (shared.connecting === connecting) { shared.settled = value; shared.readOnly = new Set(value.served.flatMap((item) => item.readOnly)); } return value; });
  return connecting;
}
/** Closes the connections; the next `workerMcp()` connects again. */
export async function closeWorkerMcp() {
  const current = shared.connecting;
  shared.connecting = undefined; shared.settled = undefined; shared.readOnly = undefined;
  // A reconnect in flight is awaited: it sees shutdown and closes the client it made, so none is left running.
  if (current) await Promise.all((await current).links.map(async (link) => { link.shutdown = true; await link.reconnecting?.catch(() => {}); await link.client.close().catch(() => {}); }));
}
/** Marks `holder` (a package's session) as using the connections; called before each use, as it costs nothing. */
export function holdWorkerMcp(holder: string) { (shared.holders ??= new Set()).add(holder); }
/** `holder` is done with the connections: the last holder closes them, so one session ending leaves the others theirs. */
export async function releaseWorkerMcp(holder: string) {
  shared.holders?.delete(holder);
  if (!shared.holders?.size) await closeWorkerMcp();
}
