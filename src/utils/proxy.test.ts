/**
 * Outbound proxy support tests (issue #337).
 *
 * Starts a local target HTTP server and two local forward proxies, then checks that
 * throttledFetch goes through the right proxy, honours NO_PROXY, and keeps using the
 * proxy even when the global dispatcher slot that Node's built-in fetch reads points
 * somewhere else (the bug: Node 26 bundles undici 8, older releases shipped undici 7).
 */
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { Agent } from 'undici';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { throttledFetch } from './helpers.js';
import { getProxyDispatcher, initProxy, redactProxyUrl } from './proxy.js';

const openSockets = new WeakMap<net.Server, Set<net.Socket>>();

function listen(server: net.Server): Promise<number> {
    // Track every connection (including CONNECT tunnels) so close can tear them down
    const sockets = new Set<net.Socket>();
    openSockets.set(server, sockets);
    server.on('connection', (socket: net.Socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    });
}

function closeServer(server: net.Server): Promise<void> {
    return new Promise((resolve) => {
        server.close(() => resolve());
        // Keep-alive connections and tunnels would otherwise hold close() open
        for (const socket of openSockets.get(server) ?? []) socket.destroy();
    });
}

function startConnectProxy(name: string, seen: string[]): http.Server {
    // Plain http:// targets arrive as absolute-form requests, https:// ones as CONNECT
    const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? '');
        seen.push(`${name} ${url.host}`);
        const upstream = http.request(url, { method: req.method, headers: req.headers }, (up) => {
            res.writeHead(up.statusCode ?? 502, up.headers);
            up.pipe(res);
        });
        upstream.on('error', () => {
            res.writeHead(502);
            res.end();
        });
        req.pipe(upstream);
    });
    server.on('connect', (req, client: net.Socket, head: Buffer) => {
        seen.push(`${name} ${req.url}`);
        const [host, port] = (req.url ?? '').split(':');
        const upstream = net.connect(Number(port), host, () => {
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head.length) upstream.write(head);
            upstream.pipe(client);
            client.pipe(upstream);
        });
        upstream.on('error', () => client.destroy());
        client.on('error', () => upstream.destroy());
    });
    return server;
}

describe('outbound proxy support', () => {
    const seen: string[] = [];
    let target: http.Server;
    let proxyA: http.Server;
    let proxyB: http.Server;
    let targetPort: number;
    let portA: number;
    let portB: number;
    let targetUrl: string;

    beforeAll(async () => {
        target = http.createServer((_req, res) => res.end('ok'));
        proxyA = startConnectProxy('A', seen);
        proxyB = startConnectProxy('B', seen);
        targetPort = await listen(target);
        portA = await listen(proxyA);
        portB = await listen(proxyB);
        targetUrl = `http://127.0.0.1:${targetPort}/`;
    });

    beforeEach(() => {
        seen.length = 0;
    });

    afterAll(async () => {
        initProxy({});
        await Promise.all([closeServer(target), closeServer(proxyA), closeServer(proxyB)]);
    });

    it('no proxy env: no dispatcher, request goes direct', async () => {
        expect(initProxy({}), 'expected no dispatcher').toBeNull();
        expect(getProxyDispatcher(), 'getProxyDispatcher should be null').toBeNull();
        const r = await throttledFetch(targetUrl);
        expect(await r.text(), 'bad body').toBe('ok');
        expect(seen, `proxy should not be used, saw ${seen.join(', ')}`).toHaveLength(0);
    });

    it('HTTP_PROXY: requests go through the proxy', async () => {
        initProxy({ HTTP_PROXY: `http://127.0.0.1:${portA}` });
        const r = await throttledFetch(targetUrl);
        expect(await r.text(), 'bad body').toBe('ok');
        expect(seen).toEqual([`A 127.0.0.1:${targetPort}`]);
    });

    it('lowercase http_proxy is honoured', async () => {
        initProxy({ http_proxy: `http://127.0.0.1:${portB}` });
        await (await throttledFetch(targetUrl)).text();
        expect(seen).toHaveLength(1);
        expect(seen[0].startsWith('B '), `saw ${seen.join(', ')}`).toBe(true);
    });

    it('HTTPS_PROXY wins over HTTP_PROXY for https URLs', async () => {
        initProxy({ HTTP_PROXY: `http://127.0.0.1:${portA}`, HTTPS_PROXY: `http://127.0.0.1:${portB}` });
        // The target speaks plain HTTP, so the TLS handshake fails; only the CONNECT matters here
        await throttledFetch(`https://127.0.0.1:${targetPort}/`).catch(() => {});
        expect(seen).toEqual([`B 127.0.0.1:${targetPort}`]);
    });

    it('NO_PROXY bypasses the proxy for listed hosts', async () => {
        initProxy({ HTTP_PROXY: `http://127.0.0.1:${portA}`, NO_PROXY: 'localhost,127.0.0.1' });
        const r = await throttledFetch(targetUrl);
        expect(await r.text(), 'bad body').toBe('ok');
        expect(seen, `proxy should be bypassed, saw ${seen.join(', ')}`).toHaveLength(0);
    });

    it('still proxied when the built-in fetch global slot points elsewhere', async () => {
        initProxy({ HTTP_PROXY: `http://127.0.0.1:${portA}` });
        // Simulate a Node whose bundled undici reads a slot we did not fill
        const slot = Symbol.for('undici.globalDispatcher.2');
        const holder = globalThis as unknown as Record<symbol, unknown>;
        const saved = holder[slot];
        holder[slot] = new Agent();
        try {
            await (await throttledFetch(targetUrl)).text();
        } finally {
            holder[slot] = saved;
        }
        expect(seen).toHaveLength(1);
        expect(seen[0].startsWith('A '), `saw ${seen.join(', ')}`).toBe(true);
    });

    it('POST body and headers pass through the proxy', async () => {
        initProxy({ HTTP_PROXY: `http://127.0.0.1:${portA}` });
        const echo = http.createServer((req, res) => {
            let body = '';
            req.on('data', (chunk: Buffer) => {
                body += chunk;
            });
            req.on('end', () => res.end(`${req.headers['x-test']}:${body}`));
        });
        const echoPort = await listen(echo);
        try {
            const r = await throttledFetch(`http://127.0.0.1:${echoPort}/`, {
                method: 'POST',
                headers: { 'X-Test': 'yes' },
                body: 'a=1'
            });
            expect(await r.text(), 'body/headers not forwarded').toBe('yes:a=1');
        } finally {
            await closeServer(echo);
        }
        expect(seen, `saw ${seen.join(', ')}`).toHaveLength(1);
    });

    it('credentials in the proxy URL are redacted for logs', () => {
        const out = redactProxyUrl('http://user:secret@proxy.example:8080');
        expect(out.includes('secret') || out.includes('user'), out).toBe(false);
        expect(out.includes('proxy.example:8080'), out).toBe(true);
        expect(redactProxyUrl('http://proxy.example:3128'), 'plain URL changed').toBe('http://proxy.example:3128/');
    });
});
