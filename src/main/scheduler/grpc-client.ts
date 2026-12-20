import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as protobuf from 'protobufjs';
import * as descriptor from 'protobufjs/ext/descriptor';
import type { GrpcServiceInfo, GrpcSource } from '../../shared/scheduler';
import type { TlsOptions } from './client-certs';

/** Enums and 64-bit numbers as strings, every field present: what JSON checks expect. */
const LOADER_OPTIONS: protoLoader.Options = { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true };
const REFLECTION_CACHE_MS = 30_000;
const MAX_MESSAGES = 1_000;

type MethodDefinition = protoLoader.MethodDefinition<object, object>;

export interface GrpcCall {
    service: string;
    method: string;
    /** Parsed JSON: an object, or for client-streaming methods an array of messages. */
    message: unknown;
    metadata: Record<string, string>;
    timeoutMs: number;
}

export interface GrpcResult {
    /** The gRPC status code; 0 is OK. */
    code: number;
    codeName: string;
    details: string;
    headers: Record<string, string>;
    trailers: Record<string, string>;
    /** The single response, or every message of a streaming response. */
    response: unknown;
    responseStream: boolean;
    durationMs: number;
}

const CODE_NAMES = Object.fromEntries(Object.entries(grpc.status).filter(([, v]) => typeof v === 'number').map(([k, v]) => [v as number, k]));

function expand(file: string): string {
    const trimmed = file.trim();
    return trimmed.startsWith('~') ? path.join(os.homedir(), trimmed.slice(1)) : trimmed;
}

/** Channel credentials: plaintext, or TLS with the host's client certificate and CA if configured. */
function credentials(source: Pick<GrpcSource, 'tls'>, tls: TlsOptions | null): grpc.ChannelCredentials {
    if (!source.tls) return grpc.credentials.createInsecure();
    if (tls?.pfx) throw new Error('gRPC needs the client certificate as PEM files (certificate and key), not PKCS#12');
    const ca = tls?.ca ? Buffer.from(tls.ca.map(c => c.toString()).join('\n')) : null;
    return grpc.credentials.createSsl(ca, tls?.key ?? null, tls?.cert ?? null);
}

function metadataObject(metadata: grpc.Metadata | undefined): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(metadata?.getMap() || {})) result[key] = Buffer.isBuffer(value) ? value.toString('base64') : String(value);
    return result;
}

// ── Server reflection ───────────────────────────────────────────────────────

function reflectionProto(version: 'v1' | 'v1alpha'): string {
    return `syntax = "proto3";
package grpc.reflection.${version};
service ServerReflection { rpc ServerReflectionInfo(stream ServerReflectionRequest) returns (stream ServerReflectionResponse); }
message ServerReflectionRequest { string host = 1; oneof message_request { string file_by_filename = 3; string file_containing_symbol = 4; string list_services = 7; } }
message ServerReflectionResponse { string valid_host = 1; ServerReflectionRequest original_request = 2;
  oneof message_response { FileDescriptorResponse file_descriptor_response = 4; ListServiceResponse list_services_response = 6; ErrorResponse error_response = 7; } }
message FileDescriptorResponse { repeated bytes file_descriptor_proto = 1; }
message ListServiceResponse { repeated ServiceResponse service = 1; }
message ServiceResponse { string name = 1; }
message ErrorResponse { int32 error_code = 1; string error_message = 2; }`;
}

interface ReflectionResponse {
    list_services_response?: { service: { name: string }[] };
    file_descriptor_response?: { file_descriptor_proto: Buffer[] };
    error_response?: { error_code: number; error_message: string };
}

async function reflect(address: string, creds: grpc.ChannelCredentials, version: 'v1' | 'v1alpha'): Promise<protoLoader.PackageDefinition> {
    const root = protobuf.parse(reflectionProto(version), { keepCase: true }).root;
    const definition = protoLoader.fromJSON(root.toJSON(), { keepCase: true, oneofs: true });
    const Client = grpc.makeGenericClientConstructor(definition[`grpc.reflection.${version}.ServerReflection`] as grpc.ServiceDefinition, 'ServerReflection');
    const client = new Client(address, creds);
    const call = client.ServerReflectionInfo({ deadline: Date.now() + 15_000 }) as grpc.ClientDuplexStream<object, ReflectionResponse>;
    const waiting: { resolve: (r: ReflectionResponse) => void; reject: (e: Error) => void }[] = [];
    call.on('data', (response: ReflectionResponse) => waiting.shift()?.resolve(response));
    call.on('error', (err: Error) => { while (waiting.length) waiting.shift()!.reject(err); });
    const ask = (request: object) => new Promise<ReflectionResponse>((resolve, reject) => {
        waiting.push({ resolve, reject });
        call.write(request);
    });

    try {
        const listed = await ask({ list_services: '' });
        if (listed.error_response) throw new Error(listed.error_response.error_message);
        const services = (listed.list_services_response?.service || []).map(s => s.name).filter(name => !name.startsWith('grpc.reflection.'));
        const files = new Map<string, descriptor.IFileDescriptorProto>();
        const add = (response: ReflectionResponse) => {
            if (response.error_response) throw new Error(response.error_response.error_message);
            for (const bytes of response.file_descriptor_response?.file_descriptor_proto || []) {
                const file = descriptor.FileDescriptorProto.decode(bytes) as unknown as descriptor.IFileDescriptorProto;
                if (file.name && !files.has(file.name)) files.set(file.name, file);
            }
        };
        for (const service of services) add(await ask({ file_containing_symbol: service }));
        // Servers usually send dependencies along; fetch any that are missing.
        for (let pass = 0; pass < 20; pass++) {
            const missing = Array.from(files.values()).flatMap(file => file.dependency || []).filter(name => !files.has(name));
            if (!missing.length) break;
            for (const name of new Set(missing)) add(await ask({ file_by_filename: name }));
        }
        const set = descriptor.FileDescriptorSet.encode({ file: Array.from(files.values()) } as descriptor.IFileDescriptorSet).finish();
        return protoLoader.loadFileDescriptorSetFromBuffer(Buffer.from(set), LOADER_OPTIONS);
    } finally {
        call.end();
        client.close();
    }
}

// ── Address ─────────────────────────────────────────────────────────────────

/**
 * Accepts an address pasted as a URL: grpc://, grpcs://, http:// or https:// and a trailing
 * slash are dropped, and grpcs:// or https:// turn TLS on. grpc-js wants host:port.
 */
export function normalizeGrpcSource<T extends GrpcSource>(source: T): T {
    const match = /^(grpcs?|https?):\/\/([^/]+)\/*$/i.exec(source.address.trim());
    if (!match) return { ...source, address: source.address.trim() };
    const secure = /^(grpcs|https)$/i.test(match[1]);
    return { ...source, address: match[2], tls: source.tls || secure };
}

// ── Definitions ─────────────────────────────────────────────────────────────

const cache = new Map<string, { at: number; stamp: string; definition: Promise<protoLoader.PackageDefinition> }>();

/** The services of a .proto file (with its imports) or of a server that offers reflection. */
export function loadDefinition(source: GrpcSource, tls: TlsOptions | null): Promise<protoLoader.PackageDefinition> {
    if (source.protoSource === 'file') {
        const file = expand(source.protoPath);
        if (!file) return Promise.reject(new Error('Choose the .proto file of the service'));
        let stamp: string;
        try {
            stamp = String(fs.statSync(file).mtimeMs);
        } catch {
            return Promise.reject(new Error(`Cannot read the .proto file ${file}`));
        }
        const includeDirs = [path.dirname(file), ...source.importPaths.split(/[\n,]/).map(expand).filter(Boolean)];
        const key = JSON.stringify(['file', file, includeDirs]);
        const cached = cache.get(key);
        if (cached?.stamp === stamp) return cached.definition;
        const definition = protoLoader.load(file, { ...LOADER_OPTIONS, includeDirs });
        cache.set(key, { at: Date.now(), stamp, definition });
        definition.catch(() => cache.delete(key));
        return definition;
    }

    const address = source.address.trim();
    if (!address) return Promise.reject(new Error('Enter the server address, such as localhost:50051'));
    const key = JSON.stringify(['reflection', address, source.tls]);
    const cached = cache.get(key);
    if (cached && Date.now() - cached.at < REFLECTION_CACHE_MS) return cached.definition;
    const creds = credentials(source, tls);
    const definition = reflect(address, creds, 'v1').catch(err => {
        if ((err as grpc.ServiceError).code === grpc.status.UNIMPLEMENTED) return reflect(address, creds, 'v1alpha');
        throw err;
    }).catch(err => {
        const code = (err as grpc.ServiceError).code;
        if (code === grpc.status.UNIMPLEMENTED) throw new Error(`${address} does not offer server reflection; choose its .proto file instead`);
        throw new Error(`Cannot read the services of ${address}: ${(err as Error).message}`);
    });
    cache.set(key, { at: Date.now(), stamp: '', definition });
    definition.catch(() => cache.delete(key));
    return definition;
}

function isService(value: unknown): value is grpc.ServiceDefinition {
    return !!value && typeof value === 'object' && !('format' in value) && Object.values(value).every(m => m && typeof m === 'object' && 'path' in m);
}

function typeName(type: { type?: unknown } | undefined): string {
    return String((type?.type as { name?: string } | undefined)?.name || '');
}

export function describe(definition: protoLoader.PackageDefinition): GrpcServiceInfo[] {
    return Object.entries(definition)
        .filter(([name, value]) => isService(value) && !name.startsWith('grpc.reflection.'))
        .map(([name, service]) => ({
            name,
            methods: Object.entries(service as unknown as Record<string, MethodDefinition>).map(([methodName, method]) => {
                let example = '{}';
                try {
                    example = JSON.stringify(method.requestDeserialize(Buffer.alloc(0)), null, 2);
                } catch {
                    // Left as an empty object.
                }
                return {
                    name: methodName,
                    requestStream: method.requestStream,
                    responseStream: method.responseStream,
                    requestType: typeName(method.requestType),
                    responseType: typeName(method.responseType),
                    example
                };
            })
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

// ── Calls ───────────────────────────────────────────────────────────────────

/** Makes one call of any kind; a status other than OK is a result for the checks, not an error. */
export function callGrpc(definition: protoLoader.PackageDefinition, source: GrpcSource, call: GrpcCall, tls: TlsOptions | null, signal?: AbortSignal): Promise<GrpcResult> {
    const service = definition[call.service];
    if (!isService(service)) return Promise.reject(new Error(`The service "${call.service}" is not defined${call.service ? '' : ': choose one'}`));
    const method = (service as unknown as Record<string, MethodDefinition>)[call.method];
    if (!method) return Promise.reject(new Error(`${call.service} has no method "${call.method}"`));
    const address = source.address.trim();
    if (!address) return Promise.reject(new Error('Enter the server address, such as localhost:50051'));

    const Client = grpc.makeGenericClientConstructor({ [call.method]: method } as unknown as grpc.ServiceDefinition, call.service);
    const client = new Client(address, credentials(source, tls));
    const metadata = new grpc.Metadata();
    for (const [key, value] of Object.entries(call.metadata)) metadata.add(key.toLowerCase(), value);
    const options = { deadline: Date.now() + call.timeoutMs };
    const messages = method.requestStream ? (Array.isArray(call.message) ? call.message : [call.message]) : [call.message];
    if (!method.requestStream && Array.isArray(call.message)) {
        return Promise.reject(new Error(`${call.method} takes one message, not a JSON array`));
    }

    return new Promise(resolve => {
        const startedAt = Date.now();
        const responses: unknown[] = [];
        const result: GrpcResult = { code: 0, codeName: 'OK', details: '', headers: {}, trailers: {}, response: null, responseStream: method.responseStream, durationMs: 0 };
        let stream: grpc.ClientUnaryCall | grpc.ClientReadableStream<unknown> | grpc.ClientWritableStream<unknown> | grpc.ClientDuplexStream<unknown, unknown>;
        let done = false;
        const finish = (status: { code: number; details: string; metadata?: grpc.Metadata }) => {
            if (done) return;
            done = true;
            signal?.removeEventListener('abort', onAbort);
            result.code = status.code;
            result.codeName = CODE_NAMES[status.code] || String(status.code);
            result.details = status.details;
            result.trailers = metadataObject(status.metadata);
            result.response = method.responseStream ? responses : responses[0] ?? null;
            result.durationMs = Date.now() - startedAt;
            client.close();
            resolve(result);
        };
        const onAbort = () => stream?.cancel();
        signal?.addEventListener('abort', onAbort);
        const onResponse = (err: grpc.ServiceError | null, response?: unknown) => {
            if (response !== undefined && response !== null) responses.push(response);
            if (err) finish(err);
        };

        const fn = (client as unknown as Record<string, (...args: unknown[]) => typeof stream>)[call.method].bind(client);
        if (!method.requestStream && !method.responseStream) stream = fn(call.message, metadata, options, onResponse);
        else if (!method.requestStream) stream = fn(call.message, metadata, options);
        else if (!method.responseStream) stream = fn(metadata, options, onResponse);
        else stream = fn(metadata, options);

        const events = stream as unknown as NodeJS.EventEmitter;
        events.on('metadata', (headers: grpc.Metadata) => { result.headers = metadataObject(headers); });
        events.on('status', (status: grpc.StatusObject) => finish(status));
        if (method.responseStream) {
            events.on('data', (message: unknown) => { if (responses.length < MAX_MESSAGES) responses.push(message); });
            // Errors arrive as a status too; the listener keeps them from being thrown.
            events.on('error', () => undefined);
        }
        if (method.requestStream) {
            const writable = stream as grpc.ClientWritableStream<unknown>;
            for (const message of messages) writable.write(message);
            writable.end();
        }
    });
}
