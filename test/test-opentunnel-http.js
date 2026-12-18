import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

function startLocalServer(extraArgs = []) {
    return new Promise((resolve, reject) => {
        const proc = spawn('node', ['dist/index.js', 'opentunnel', '--local-only', ...extraArgs], {
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        const timer = setTimeout(() => {
            proc.kill('SIGTERM');
            reject(new Error('Timed out waiting for local HTTP MCP endpoint'));
        }, 15000);

        let stderr = '';
        proc.stderr.on('data', (chunk) => {
            stderr += chunk.toString();
        });
        proc.stdout.on('data', (chunk) => {
            const text = chunk.toString();
            const match = text.match(/Local Streamable HTTP MCP listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)/);
            if (match) {
                clearTimeout(timer);
                resolve({ proc, url: match[1] });
            }
        });
        proc.on('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`Server exited early (${code}): ${stderr}`));
        });
    });
}

async function runTests() {
    const { proc, url } = await startLocalServer();
    try {
        const healthUrl = url.replace(/\/mcp$/, '/health');
        const healthRes = await fetch(healthUrl);
        assert.equal(healthRes.status, 200);
        const health = await healthRes.json();
        assert.equal(health.status, 'ok');

        const client = new Client({ name: 'test-http-client', version: '1.0.0' });
        const transport = new StreamableHTTPClientTransport(new URL(url));
        await client.connect(transport);

        const tools = await client.listTools();
        assert(tools.tools.some((t) => t.name === 'read_file'));
        assert(tools.tools.some((t) => t.name === 'list_directory'));

        const listRes = await client.callTool({ name: 'list_directory', arguments: { path: process.cwd() } });
        assert.notEqual(listRes.isError, true);

        await transport.close();
        await client.close();
    } finally {
        proc.kill('SIGTERM');
    }

    const tokenSecret = 'test-secret-123';
    const authed = await startLocalServer(['--token', tokenSecret]);
    try {
        const unauthRes = await fetch(authed.url, { method: 'POST' });
        assert.equal(unauthRes.status, 401);

        const client = new Client({ name: 'test-auth-client', version: '1.0.0' });
        const transport = new StreamableHTTPClientTransport(new URL(authed.url), {
            requestInit: { headers: { Authorization: `Bearer ${tokenSecret}` } },
        });
        await client.connect(transport);
        const tools = await client.listTools();
        assert(tools.tools.length > 0);
        await transport.close();
        await client.close();
    } finally {
        authed.proc.kill('SIGTERM');
    }

    console.log('test-opentunnel-http passed');
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
