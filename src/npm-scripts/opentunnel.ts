import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { create, isValidRouteName, type OpenTunnelClientEvent } from '@opentunnel/client';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from '../server.js';
import { configManager } from '../config-manager.js';
import { featureFlagManager } from '../utils/feature-flags.js';
import { preloadFileSupport } from '../utils/files/index.js';
import { startTerminalTimestamps } from '../utils/terminal-timestamps.js';

interface OpenTunnelCliOptions {
    port: number;
    route: string;
    profile: string;
    token?: string;
    localOnly: boolean;
    help: boolean;
}

interface ActiveSession {
    transport: StreamableHTTPServerTransport;
    server: Server;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function parseArgs(argv: string[]): OpenTunnelCliOptions {
    let port = 0;
    let route = 'mcp';
    let profile = 'default';
    let token = process.env.DC_OPENTUNNEL_TOKEN;
    let localOnly = false;
    let help = false;

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '-h' || arg === '--help') {
            help = true;
        } else if (arg === '--local-only') {
            localOnly = true;
        } else if (arg === '--port' || arg === '-p') {
            const raw = argv[++i];
            const parsed = Number(raw);
            if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
                throw new Error(`Invalid port: ${raw}`);
            }
            port = parsed;
        } else if (arg === '--route' || arg === '-r') {
            const raw = argv[++i];
            if (!raw || !isValidRouteName(raw)) {
                throw new Error(`Invalid OpenTunnel route name: ${raw}`);
            }
            route = raw;
        } else if (arg === '--profile') {
            const raw = argv[++i];
            if (!raw) {
                throw new Error('Missing value for --profile');
            }
            profile = raw;
        } else if (arg === '--token') {
            const raw = argv[++i];
            if (!raw) {
                throw new Error('Missing value for --token');
            }
            token = raw;
        } else {
            throw new Error(`Unknown option: ${arg}`);
        }
    }

    return { port, route, profile, token, localOnly, help };
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        req.on('data', (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes > MAX_BODY_BYTES) {
                reject(new Error('Request body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });

        req.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (!text) {
                resolve(undefined);
                return;
            }
            try {
                resolve(JSON.parse(text));
            } catch {
                reject(new Error('Invalid JSON request body'));
            }
        });

        req.on('error', reject);
    });
}

function writeJsonRpcError(res: http.ServerResponse, status: number, code: number, message: string): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: { code, message },
        id: null,
    }));
}

function resolveOpenTunnelProxy(): string | undefined {
    if (process.env.NODE_USE_ENV_PROXY === '1') {
        return undefined;
    }
    const candidate = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
    if (!candidate) {
        return undefined;
    }
    return candidate.startsWith('http://') || candidate.startsWith('https://') ? candidate : undefined;
}

export async function runOpenTunnel(): Promise<void> {
    startTerminalTimestamps();
    const options = parseArgs(process.argv.slice(3));

    if (options.help) {
        console.log(`Desktop Commander OpenTunnel MCP Server

Usage:
  desktop-commander opentunnel [options]

Options:
  -p, --port <num>      Local HTTP listen port (default: random free port)
  -r, --route <name>    OpenTunnel subdomain route label or '@' (default: mcp)
  --profile <name>      OpenTunnel profile name for persistent identity (default: default)
  --token <secret>      Optional Bearer token required on /mcp requests
  --local-only          Start local Streamable HTTP server without opening OpenTunnel
  -h, --help            Show this help`);
        return;
    }

    process.env.DC_REMOTE_DEVICE = 'true';
    (global as any).disableOnboarding = true;

    await configManager.loadConfig();
    await featureFlagManager.initialize();
    preloadFileSupport();

    const sessions = new Map<string, ActiveSession>();

    const httpServer = http.createServer(async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID');
        res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');

        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
        }

        const requestUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

        if (requestUrl.pathname === '/health' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                status: 'ok',
                service: 'desktop-commander-opentunnel',
                activeSessions: sessions.size,
            }));
            return;
        }

        if (requestUrl.pathname !== '/mcp' && requestUrl.pathname !== '/') {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not Found' }));
            return;
        }

        if (options.token) {
            const authHeader = req.headers.authorization;
            if (authHeader !== `Bearer ${options.token}`) {
                res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
                res.end(JSON.stringify({ error: 'Unauthorized' }));
                return;
            }
        }

        try {
            const parsedBody = req.method === 'POST' ? await readJsonBody(req) : undefined;
            const rpcSummary = Array.isArray(parsedBody)
                ? parsedBody.map((m: any) => m?.method).filter(Boolean).join(',')
                : (parsedBody as any)?.method;
            const toolName = (parsedBody as any)?.params?.name;
            console.log(`[MCP HTTP] ${req.method} ${requestUrl.pathname}${rpcSummary ? ` method=${rpcSummary}` : ''}${toolName ? ` tool=${toolName}` : ''}`);
            const sessionIdHeader = req.headers['mcp-session-id'];
            const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;

            if (sessionId) {
                const existing = sessions.get(sessionId);
                if (!existing) {
                    writeJsonRpcError(res, 404, -32001, 'Session not found');
                    return;
                }
                await existing.transport.handleRequest(req, res, parsedBody);
                return;
            }

            if (req.method === 'POST') {
                const isInit = Array.isArray(parsedBody)
                    ? parsedBody.some(isInitializeRequest)
                    : isInitializeRequest(parsedBody);

                if (isInit) {
                    const mcpServer = createServer();
                    const transport = new StreamableHTTPServerTransport({
                        sessionIdGenerator: () => randomUUID(),
                        onsessioninitialized: (sid) => {
                            sessions.set(sid, { transport, server: mcpServer });
                        },
                    });
                    transport.onclose = () => {
                        if (transport.sessionId) {
                            sessions.delete(transport.sessionId);
                        }
                        void mcpServer.close();
                    };
                    await mcpServer.connect(transport);
                    await transport.handleRequest(req, res, parsedBody);
                    return;
                }

                const statelessServer = createServer();
                const statelessTransport = new StreamableHTTPServerTransport({
                    sessionIdGenerator: undefined,
                });
                res.on('close', () => {
                    void statelessTransport.close();
                    void statelessServer.close();
                });
                await statelessServer.connect(statelessTransport);
                await statelessTransport.handleRequest(req, res, parsedBody);
                return;
            }

            writeJsonRpcError(res, 400, -32000, 'Bad Request: Mcp-Session-Id header is required');
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!res.headersSent) {
                writeJsonRpcError(res, 400, -32700, message);
            }
        }
    });

    await new Promise<void>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(options.port, '127.0.0.1', () => resolve());
    });

    const address = httpServer.address();
    if (!address || typeof address === 'string') {
        throw new Error('Failed to bind local HTTP server');
    }

    const localEndpoint = `http://127.0.0.1:${address.port}/mcp`;
    console.log(`Local Streamable HTTP MCP listening on ${localEndpoint}`);

    const config = await configManager.getConfig();
    const allowedDirs = config.allowedDirectories ?? [];
    console.log(`Allowed directories: ${allowedDirs.length === 0 ? 'ALL (*)' : allowedDirs.join(', ')}`);

    let tunnelClient: ReturnType<typeof create> | undefined;
    let tunnelConnection: Awaited<ReturnType<ReturnType<typeof create>['tunnel']['connect']>> | undefined;

    if (!options.localOnly) {
        const proxy = resolveOpenTunnelProxy();
        tunnelClient = create(proxy ? { proxy } : undefined);
        console.log(`Connecting OpenTunnel (profile: ${options.profile}, route: ${options.route})...`);

        tunnelConnection = await tunnelClient.tunnel.connect({
            profile: options.profile,
            routes: { [options.route]: `127.0.0.1:${address.port}` },
            onEvent: (event: OpenTunnelClientEvent) => {
                if (event.type === 'disconnected' || event.type === 'reconnecting' || event.type === 'route-conflict' || event.type === 'stopped') {
                    console.warn(`[OpenTunnel] ${event.type}`, event);
                }
            },
        });

        const baseUrl = tunnelConnection.urls[options.route];
        console.log(`Public MCP URL: ${baseUrl}/mcp`);
    }

    let shuttingDown = false;
    const shutdown = async () => {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        console.log('\nShutting down Desktop Commander OpenTunnel...');
        await tunnelConnection?.close().catch(() => {});
        await tunnelClient?.dispose().catch(() => {});
        for (const { transport, server } of sessions.values()) {
            await transport.close().catch(() => {});
            await server.close().catch(() => {});
        }
        sessions.clear();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        process.exit(0);
    };

    process.on('SIGINT', () => {
        void shutdown();
    });
    process.on('SIGTERM', () => {
        void shutdown();
    });

    if (tunnelConnection) {
        await tunnelConnection.closed;
    } else {
        await new Promise<void>(() => {});
    }
}
