import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { ReflectionService } from '@grpc/reflection';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import { WebSocketServer } from 'ws';
import { callGrpc, describe as describeGrpc, loadDefinition, normalizeGrpcSource } from '../../src/main/scheduler/grpc-client';
import type { CookieJar } from '../../src/main/scheduler/node-http';
import { runWebSocket, WsSpec } from '../../src/main/scheduler/ws-client';

interface Req { name: string; times: string; mood: string }
interface Reply { message: string; mood?: string }

const cookies: CookieJar = { header: async () => 'sid=abc', store: async () => undefined };

describe('WebSocket node client', () => {
    let server: WebSocketServer;
    let url: string;
    let lastHeaders: Record<string, string | string[] | undefined> = {};

    beforeAll(async () => {
        server = new WebSocketServer({ port: 0 });
        await new Promise(resolve => server.on('listening', resolve));
        url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/chat`;
        server.on('connection', (socket, request) => {
            lastHeaders = request.headers;
            socket.send(JSON.stringify({ type: 'welcome' }));
            socket.on('message', data => {
                const text = data.toString();
                if (text === 'bye') return socket.close(4000, 'done');
                socket.send(JSON.stringify({ type: 'echo', text }));
            });
        });
    });
    afterAll(() => new Promise(resolve => server.close(resolve)));

    const spec = (patch: Partial<WsSpec>): WsSpec => ({ url, headers: { 'X-Test': '1' }, protocols: [], messages: [], waitFor: 'count', count: 1, matchText: '', timeoutMs: 3000, ...patch });

    test('sends messages in order, waits for a count and sends the cookies', async () => {
        const result = await runWebSocket(spec({ messages: ['one', 'two'], count: 3 }), { cookies, tls: null });
        expect(result.status).toBe(101);
        expect(result.satisfied).toBe(true);
        expect(result.frames.map(f => `${f.direction}:${f.data}`)).toEqual(expect.arrayContaining(['sent:one', 'sent:two', 'received:{"type":"echo","text":"two"}']));
        expect(result.frames.filter(f => f.direction === 'received')).toHaveLength(3);
        expect(lastHeaders.cookie).toBe('sid=abc');
        expect(lastHeaders['x-test']).toBe('1');
    });

    test('waits for a matching message or for the server to close', async () => {
        const match = await runWebSocket(spec({ messages: ['ping'], waitFor: 'match', matchText: '"text":"ping"' }), { cookies, tls: null });
        expect(match.satisfied).toBe(true);
        const closed = await runWebSocket(spec({ messages: ['bye'], waitFor: 'close' }), { cookies, tls: null });
        expect(closed).toMatchObject({ satisfied: true, closeCode: 4000, closeReason: 'done' });
    });

    test('reports an unmet wait after the timeout with what arrived', async () => {
        const result = await runWebSocket(spec({ count: 5, timeoutMs: 400 }), { cookies, tls: null });
        expect(result.satisfied).toBe(false);
        expect(result.frames).toHaveLength(1);
    });

    test('fails to connect with a clear error', async () => {
        await expect(runWebSocket(spec({ url: 'ws://127.0.0.1:1/' }), { cookies, tls: null })).rejects.toThrow('Could not connect');
        await expect(runWebSocket(spec({ url: 'ftp://x' }), { cookies, tls: null })).rejects.toThrow('ws:// or wss://');
    });
});

describe('gRPC node client', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowtap-grpc-'));
    const protoPath = path.join(dir, 'greeter.proto');
    fs.writeFileSync(protoPath, `syntax = "proto3";
package demo.v1;
import "common.proto";
service Greeter {
  rpc SayHello (HelloRequest) returns (HelloReply);
  rpc Countdown (HelloRequest) returns (stream HelloReply);
  rpc Collect (stream HelloRequest) returns (HelloReply);
  rpc Chat (stream HelloRequest) returns (stream HelloReply);
}
message HelloRequest { string name = 1; int64 times = 2; Mood mood = 3; }
`);
    fs.writeFileSync(path.join(dir, 'common.proto'), `syntax = "proto3";
package demo.v1;
enum Mood { NEUTRAL = 0; HAPPY = 1; }
message HelloReply { string message = 1; Mood mood = 2; }
`);
    let server: grpc.Server;
    let address: string;
    const source = () => ({ address, tls: false, protoSource: 'reflection' as const, protoPath: '', importPaths: '' });

    beforeAll(async () => {
        const definition = protoLoader.loadSync(protoPath, { keepCase: true, includeDirs: [dir] });
        const proto = grpc.loadPackageDefinition(definition) as unknown as { demo: { v1: { Greeter: grpc.ServiceClientConstructor } } };
        server = new grpc.Server();
        server.addService(proto.demo.v1.Greeter.service, {
            SayHello: (call: grpc.ServerUnaryCall<Req, Reply>, callback: grpc.sendUnaryData<Reply>) => {
                if (call.request.name === 'error') return callback({ code: grpc.status.INVALID_ARGUMENT, details: 'bad name' } as grpc.ServiceError);
                const meta = new grpc.Metadata();
                meta.set('x-served-by', 'test');
                call.sendMetadata(meta);
                callback(null, { message: `Hello ${call.request.name} (${call.metadata.get('x-user')[0] || 'anonymous'})`, mood: call.request.mood });
            },
            Countdown: (call: grpc.ServerWritableStream<Req, Reply>) => {
                for (let i = Number(call.request.times); i > 0; i--) call.write({ message: String(i) });
                call.end();
            },
            Collect: (call: grpc.ServerReadableStream<Req, Reply>, callback: grpc.sendUnaryData<Reply>) => {
                const names: string[] = [];
                call.on('data', (m: Req) => names.push(m.name));
                call.on('end', () => callback(null, { message: names.join('+') }));
            },
            Chat: (call: grpc.ServerDuplexStream<Req, Reply>) => {
                call.on('data', (m: Req) => call.write({ message: `re: ${m.name}` }));
                call.on('end', () => call.end());
            }
        });
        new ReflectionService(definition).addToServer(server);
        const port = await new Promise<number>((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, p) => (err ? reject(err) : resolve(p))));
        address = `127.0.0.1:${port}`;
    });
    afterAll(() => server.forceShutdown());

    test('lists services and methods from server reflection, with example messages', async () => {
        const services = describeGrpc(await loadDefinition(source(), null));
        expect(services.map(s => s.name)).toEqual(['demo.v1.Greeter']);
        const methods = services[0].methods;
        expect(methods.map(m => [m.name, m.requestStream, m.responseStream])).toEqual([
            ['SayHello', false, false], ['Countdown', false, true], ['Collect', true, false], ['Chat', true, true]
        ]);
        expect(methods[0].requestType).toBe('HelloRequest');
        expect(JSON.parse(methods[0].example)).toEqual({ name: '', times: '0', mood: 'NEUTRAL' });
    });

    test('reads a .proto file with its imports', async () => {
        const definition = await loadDefinition({ ...source(), protoSource: 'file', protoPath }, null);
        expect(describeGrpc(definition)[0].methods).toHaveLength(4);
    });

    test('makes unary calls with metadata, enums as names and errors as statuses', async () => {
        const definition = await loadDefinition(source(), null);
        const call = (method: string, message: unknown) => callGrpc(definition, source(), { service: 'demo.v1.Greeter', method, message, metadata: { 'X-User': 'ann' }, timeoutMs: 3000 }, null);
        const ok = await call('SayHello', { name: 'Bob', mood: 'HAPPY' });
        expect(ok).toMatchObject({ code: 0, codeName: 'OK', response: { message: 'Hello Bob (ann)', mood: 'HAPPY' } });
        expect(ok.headers['x-served-by']).toBe('test');
        const failed = await call('SayHello', { name: 'error' });
        expect(failed).toMatchObject({ code: 3, codeName: 'INVALID_ARGUMENT', details: 'bad name', response: null });
    });

    test('collects streamed responses and sends arrays to streaming requests', async () => {
        const definition = await loadDefinition(source(), null);
        const call = (method: string, message: unknown) => callGrpc(definition, source(), { service: 'demo.v1.Greeter', method, message, metadata: {}, timeoutMs: 3000 }, null);
        expect((await call('Countdown', { times: 3 })).response).toEqual([{ message: '3', mood: 'NEUTRAL' }, { message: '2', mood: 'NEUTRAL' }, { message: '1', mood: 'NEUTRAL' }]);
        expect((await call('Collect', [{ name: 'a' }, { name: 'b' }])).response).toMatchObject({ message: 'a+b' });
        expect((await call('Chat', [{ name: 'x' }, { name: 'y' }])).response).toEqual([{ message: 're: x', mood: 'NEUTRAL' }, { message: 're: y', mood: 'NEUTRAL' }]);
        await expect(call('SayHello', [{ name: 'a' }])).rejects.toThrow('takes one message');
    });

    test('explains a server without reflection and an unknown service', async () => {
        const plain = new grpc.Server();
        const port = await new Promise<number>((resolve, reject) => plain.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, p) => (err ? reject(err) : resolve(p))));
        await expect(loadDefinition({ ...source(), address: `127.0.0.1:${port}` }, null)).rejects.toThrow('does not offer server reflection');
        plain.forceShutdown();
        const definition = await loadDefinition(source(), null);
        await expect(callGrpc(definition, source(), { service: 'demo.v1.Nope', method: 'X', message: {}, metadata: {}, timeoutMs: 1000 }, null)).rejects.toThrow('is not defined');
    });
});

describe('gRPC addresses', () => {
    const source = (address: string, tls = false) => ({ address, tls, protoSource: 'reflection' as const, protoPath: '', importPaths: '' });
    test('accepts URLs and turns TLS on for secure schemes', () => {
        expect(normalizeGrpcSource(source(' localhost:50051 '))).toMatchObject({ address: 'localhost:50051', tls: false });
        expect(normalizeGrpcSource(source('grpc://localhost:50051/'))).toMatchObject({ address: 'localhost:50051', tls: false });
        expect(normalizeGrpcSource(source('https://api.test'))).toMatchObject({ address: 'api.test', tls: true });
        expect(normalizeGrpcSource(source('grpcs://api.test:443'))).toMatchObject({ address: 'api.test:443', tls: true });
        expect(normalizeGrpcSource(source('http://api.test', true))).toMatchObject({ address: 'api.test', tls: true });
    });
});
