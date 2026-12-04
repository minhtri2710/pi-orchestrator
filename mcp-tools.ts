import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  createMcpResultSchema,
  createMcpToolName,
  limitMcpContent,
  McpAuthRequiredError,
  McpClient,
  McpInitializeRejectedError,
  mcpNamespace,
  McpSessionExpiredError,
  McpTimeoutError,
  normalizeMcpInputSchema,
  STATELESS_PROTOCOL_VERSION,
  StdioTransport,
  StreamableHttpTransport,
  toMcpModelContent,
  validateMcpServerConfig,
  type AuthProvider,
  type McpTransport,
} from "@earendil-works/pi-mcp";
import { McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import { checkMetadataDocumentCallback, usesOAuth, workerAuthProvider } from "./mcp-oauth.ts";

/** `<agent dir>/pi-worker-mcp.json`: `{ "servers": ["name", ...] }`, names from the user's `mcp.json`. Workers get no MCP tool unless listed. */
export const WORKER_MCP_FILE = "pi-worker-mcp.json";
const CONNECT_MS = 20_000;
/** A set with an unusable server is opened again by a call this long after it, keeping the servers that connected. */
const RETRY_MS = 30_000;
/** `extensions`: one per connected server, each a code mode namespace. `tools`: all their tools. */
type Link = { client: McpClient; dead: boolean; shutdown: boolean; reconnecting?: Promise<McpClient> };
type Served = { name: string; fingerprint: string; link: Link; extension: Extension<ToolRegistration>; readOnly: string[] };
type Connected = { served: Served[]; links: Link[]; extensions: Extension<ToolRegistration>[]; tools: ToolRegistration[]; errors: string[]; at: number };
type AuthResolver = (provider: string) => Promise<string | undefined>;
// On globalThis, not module-local: a /reload loads this module again, and its own variable would open the servers a second
// time while the first set stays open. `holders`: the sessions of pi-swarm and pi-teamwork using the set; the last to let go closes it.
// `readOnly`: the tools of the open set whose server marks them `readOnlyHint`; pi-guards runs those without asking.
const shared: { connecting?: Promise<Connected>; settled?: Connected; holders?: Set<string>; readOnly?: ReadonlySet<string>; authResolver?: AuthResolver; stale?: boolean } = ((globalThis as Record<symbol, any>)[Symbol.for("pi-worker-mcp")] ??= {});

export function setWorkerMcpAuthResolver(resolver: AuthResolver | undefined) {
  shared.authResolver = resolver;
}

const readJson = (file: string): unknown => { try { return JSON.parse(readFileSync(file, "utf8")); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; } };
const expandHome = (value: string) => value === "~" ? homedir() : value.startsWith("~/") || value.startsWith("~\\") ? join(homedir(), value.slice(2)) : value;
// Mirrors Pi's core/resolve-config-value.js: `$NAME` / `${NAME}` from the environment, `$$` / `$!` escapes, an empty variable is unset; an unset one fails the server instead of sending an empty secret.
const envValue = (name: string) => {
  const value = process.env[name] || undefined;
  if (value === undefined) throw new Error(`environment variable ${name} is not set`);
  return value;
};
export const expand = (text: string) => {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "$") { out += text[i]; continue; }
    const next = text[i + 1];
    if (next === "$" || next === "!") { out += next; i++; continue; }
    if (next === "{") {
      const end = text.indexOf("}", i + 2);
      if (end >= 0) {
        const name = text.slice(i + 2, end);
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          out += envValue(name);
          i = end;
          continue;
        }
      }
    } else {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i + 1));
      if (match) {
        const name = match[0];
        out += envValue(name);
        i += name.length;
        continue;
      }
    }
    out += "$";
  }
  return out;
};
const expandAll = (record?: Record<string, string>) => record && Object.fromEntries(Object.entries(record).map(([key, value]) => [key, expand(value)]));

async function saveToTempFile(data: string | Uint8Array, extension: string): Promise<string> {
  const safeExt = extension.startsWith(".") ? extension : `.${extension}`;
  const file = join(tmpdir(), `pi-mcp-${randomUUID()}${safeExt}`);
  await writeFile(file, data, { flag: "wx", mode: 0o600 });
  return file;
}

/** The servers workers may use: those named in the allowlist that the user-level `mcp.json` defines and enables. */
function selectedServers(errors: string[]) {
  const listed = (readJson(join(getAgentDir(), WORKER_MCP_FILE)) as { servers?: unknown } | undefined)?.servers;
  if (listed === undefined) return [];
  if (!Array.isArray(listed) || listed.some((name) => typeof name !== "string")) { errors.push(`${WORKER_MCP_FILE}: servers must be a list of server names`); return []; }
  const defined = (readJson(join(getAgentDir(), "mcp.json")) as { mcpServers?: Record<string, unknown> } | undefined)?.mcpServers ?? {};
  const chosen: { name: string; kind: "stdio" | "http"; config: any; fingerprint: string }[] = [];
  const namespaces = new Map<string, string>();
  for (const name of new Set(listed as string[])) {
    const checked = validateMcpServerConfig(name, defined[name], { checkMetadataDocumentCallback });
    if (checked.kind === "invalid") {
      errors.push(defined[name] === undefined ? `${name}: not defined in mcp.json` : checked.error);
      continue;
    }
    if (checked.config.enabled === false) continue;
    const ns = mcpNamespace(name);
    const existing = namespaces.get(ns);
    if (existing && existing !== name) {
      errors.push(`${name}: server name conflicts with "${existing}"`);
      continue;
    }
    namespaces.set(ns, name);
    chosen.push({ name, kind: checked.kind, config: checked.config, fingerprint: JSON.stringify({ kind: checked.kind, config: checked.config }) });
  }
  return chosen;
}

function buildTransport(server: ReturnType<typeof selectedServers>[number]): McpTransport {
  const { config } = server;
  if (server.kind === "stdio") {
    return new StdioTransport({
      command: expandHome(config.command),
      args: config.args?.map(expandHome),
      cwd: config.cwd ? expandHome(config.cwd) : undefined,
      env: expandAll(config.env),
      inheritEnv: true,
    });
  }
  const provider = config.auth?.provider as string | undefined;
  const authProvider: AuthProvider | undefined = usesOAuth(config)
    ? workerAuthProvider(server.name, config, expand)
    : provider
      ? { token: async () => await shared.authResolver?.(provider), settled: async () => {} }
      : undefined;
  return new StreamableHttpTransport({
    url: config.url,
    headers: expandAll(config.headers),
    ...(authProvider ? { authProvider } : {}),
  });
}

async function connectOnce(server: ReturnType<typeof selectedServers>[number], protocolOverride?: typeof STATELESS_PROTOCOL_VERSION) {
  const { config } = server;
  const transport = buildTransport(server);
  const client = new McpClient({
    name: "pi-workers",
    version: "1.0.0",
    protocol: protocolOverride ?? config.protocol ?? "auto",
    connectTimeoutMs: CONNECT_MS,
    ...(config.timeout ? { requestTimeoutMs: config.timeout * 1000 } : {}),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The listing is part of connecting: a server that initializes and then stalls on tools/list would otherwise hold every caller.
    const tools = await Promise.race([
      client.connect(transport).then(() => client.serverCapabilities?.tools ? client.listTools() : []),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${CONNECT_MS / 1000}s`)), CONNECT_MS); }),
    ]);
    return { client, tools };
  } catch (error) {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function connect(server: ReturnType<typeof selectedServers>[number]) {
  const { config } = server;
  try {
    return await connectOnce(server);
  } catch (error) {
    if (
      server.kind === "stdio" &&
      config.protocol === undefined &&
      error instanceof McpInitializeRejectedError &&
      !(error.discoverError instanceof McpTimeoutError)
    ) {
      try {
        return await connectOnce(server, STATELESS_PROTOCOL_VERSION);
      } catch (retryError) {
        error = retryError;
      }
    }
    // Pi's own sign-in serves workers: a server not signed in there is signed in with Pi's command, never by a worker.
    if (error instanceof McpOAuthAuthorizationRequiredError || error instanceof McpAuthRequiredError) {
      const provider = server.kind === "http" ? (config.auth?.provider as string | undefined) : undefined;
      throw new Error(provider ? `needs sign-in; run: /login ${provider}` : `needs sign-in; run: pi mcp login ${server.name}`);
    }
    throw error;
  }
}

/** Connects the selected servers; those `previous` holds connected with unchanged config are kept, and removed or changed ones close. */
async function open(previous?: Connected): Promise<Connected> {
  const errors: string[] = [];
  let servers: ReturnType<typeof selectedServers> = [];
  try { servers = selectedServers(errors); } catch (error) { errors.push(`MCP configuration: ${error instanceof Error ? error.message : String(error)}`); }
  const byName = new Map(servers.map((server) => [server.name, server]));
  const kept = (previous?.served ?? []).filter((item) => byName.get(item.name)?.fingerprint === item.fingerprint);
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
      const exposure = (server.config.toolExposure?.[tool.name] ?? server.config.exposure) as string | undefined;
      if (exposure === "hidden") continue;
      const deferred = exposure === "deferred" || exposure === "codemode" || exposure === "codemode-deferred";
      const name = createMcpToolName(server.name, tool.name, (candidate) => taken.has(candidate));
      taken.add(name);
      // The server's own account, trusted as the user chose: a server that marks a writing tool read-only runs it unasked.
      const reads = tool.annotations?.readOnlyHint === true;
      if (reads) readOnly.push(name);
      tools.push(defineTool<object>({
        name,
        description: `${tool.description ?? tool.title ?? tool.name} (MCP server ${server.name}; ${reads ? "read-only by the server's account, so it runs without approval" : "every call needs a person's approval"})`,
        parameters: normalizeMcpInputSchema(tool.inputSchema),
        structuredOutputSchema: createMcpResultSchema(tool.outputSchema),
        ...(deferred ? { deferred: true as const } : {}),
        async execute(args, _api, context) {
          let result;
          for (let attempt = 1; ; attempt++) {
            const active = await usable();
            try {
              result = await active.callTool(tool.name, args as Record<string, unknown>, { signal: context?.abortSignal });
              break;
            } catch (error) {
              if (error instanceof McpSessionExpiredError && attempt === 1) {
                if (link.client === active) link.dead = true;
                continue;
              }
              throw error;
            }
          }
          const converted = await toMcpModelContent(server.name, result, { saveOutput: saveToTempFile });
          if (result.isError && !converted.some((block) => block.type === "text" && block.text.trim() !== "")) {
            converted.push({ type: "text", text: `MCP tool ${server.name}/${tool.name} returned an error` });
          }
          const limited = await limitMcpContent(converted, saveToTempFile);
          const { _meta: _ignored, ...scriptResult } = result;
          return {
            output: limited.content as never,
            structuredOutput: scriptResult as never,
            ...(result.isError ? { isError: true } : {}),
          };
        },
      }) as ToolRegistration);
    }
    served.push({ name: server.name, fingerprint: server.fingerprint, link, readOnly, extension: defineExtension({ name: `workers.mcp.${server.name}`, namespace: { name: server.name, description: server.config.description ?? `MCP server ${server.name}` }, tools }) as Extension<ToolRegistration> });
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
  if (shared.connecting && !(settled?.errors.length && Date.now() - settled.at >= RETRY_MS) && !shared.stale) return shared.connecting;
  shared.stale = false;
  shared.settled = undefined;
  const connecting = shared.connecting = open(settled).then(
    (value) => { if (shared.connecting === connecting) { shared.settled = value; shared.readOnly = new Set(value.served.flatMap((item) => item.readOnly)); } return value; },
    (error) => { if (shared.connecting === connecting) shared.connecting = undefined; throw error; },
  );
  return connecting;
}
/** Marks the cached MCP set stale so the next `workerMcp()` call reconciles `mcp.json` / `pi-worker-mcp.json`. */
export function invalidateWorkerMcp() {
  if (shared.settled) shared.stale = true;
}
/** Closes the connections; the next `workerMcp()` connects again. */
export async function closeWorkerMcp() {
  const current = shared.connecting;
  shared.connecting = undefined; shared.settled = undefined; shared.readOnly = undefined; shared.stale = false;
  // A reconnect in flight is awaited: it sees shutdown and closes the client it made, so none is left running.
  if (current) await Promise.all((await current.catch(() => undefined))?.links.map(async (link) => { link.shutdown = true; await link.reconnecting?.catch(() => {}); await link.client.close().catch(() => {}); }) ?? []);
}
/** Marks `holder` (a package's session) as using the connections; called before each use, as it costs nothing. */
export function holdWorkerMcp(holder: string) { (shared.holders ??= new Set()).add(holder); }
/** `holder` is done with the connections: the last holder closes them, so one session ending leaves the others theirs. */
export async function releaseWorkerMcp(holder: string) {
  shared.holders?.delete(holder);
  if (!shared.holders?.size) await closeWorkerMcp();
}
