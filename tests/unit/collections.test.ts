import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { collectionRequests, importCollection } from '../../src/main/scheduler/importers';
import { FolderBackend } from '../../src/main/scheduler/workspace';
import { collectionItemWithDefaults, newCollectionCall } from '../../src/shared/scheduler-defaults';
import { Collection, CollectionGrpc, CollectionItem, CollectionWebSocket } from '../../src/shared/scheduler';

describe('collection items', () => {
    test('new calls of each kind start from the defaults of their node', () => {
        const ws = newCollectionCall('websocket') as CollectionWebSocket;
        const grpc = newCollectionCall('grpc') as CollectionGrpc;
        expect(newCollectionCall('request').kind).toBe('request');
        expect(ws).toMatchObject({ kind: 'websocket', name: 'New WebSocket', data: { url: '', waitFor: 'count', count: 1 } });
        expect(grpc).toMatchObject({ kind: 'grpc', name: 'New gRPC call', data: { protoSource: 'reflection', message: '{}' } });
        expect(ws.id).not.toBe(grpc.id);
    });

    test('fills missing fields and keeps the kind of every item, in folders too', () => {
        const items = [
            { kind: 'websocket', id: 'w', name: 'Chat', data: { url: 'ws://x' } },
            { kind: 'folder', id: 'f', name: 'Folder', items: [{ kind: 'grpc', id: 'g', name: 'Greet', data: { address: 'localhost:1' } }] },
            { kind: 'request', id: 'r', name: 'Old', request: { method: 'GET', url: 'http://x' } }
        ] as unknown as CollectionItem[];
        const [ws, folder, request] = items.map(collectionItemWithDefaults);
        expect(ws).toMatchObject({ kind: 'websocket', description: '', data: { url: 'ws://x', timeoutSec: 10, messages: [] } });
        expect(folder.kind === 'folder' && folder.items[0]).toMatchObject({ kind: 'grpc', data: { address: 'localhost:1', timeoutSec: 30, metadata: [] } });
        expect(request).toMatchObject({ kind: 'request', assertions: [], request: { url: 'http://x', body: { mode: 'none' } } });
    });

    test('a Flowtap collection imports with its WebSocket and gRPC calls under new ids', () => {
        const collection: Collection = {
            id: 'c', name: 'Streams', description: '',
            items: [newCollectionCall('websocket'), { kind: 'folder', id: 'f', name: 'rpc', items: [newCollectionCall('grpc')] }]
        };
        const { collection: imported } = importCollection('auto', JSON.stringify({ kind: 'flowtap-collection', collection }));
        expect(imported.items.map(item => item.kind)).toEqual(['websocket', 'folder']);
        const folder = imported.items[1];
        expect(folder.kind === 'folder' && folder.items[0].kind).toBe('grpc');
        expect(imported.items[0].id).not.toBe(collection.items[0].id);
        // Only HTTP requests carry uploads, so only they are checked for file paths.
        expect(collectionRequests(imported.items)).toEqual([]);
    });

    test('a .proto file inside a workspace folder is written relative to it', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flowtap-collections-'));
        try {
            const values = new Map<string, string>();
            const backend = new FolderBackend(root, { get: key => values.get(key), set: (key, value) => { if (value) values.set(key, value); else values.delete(key); } });
            const grpc = newCollectionCall('grpc') as CollectionGrpc;
            grpc.data.protoSource = 'file';
            grpc.data.protoPath = path.join(root, 'proto', 'greeter.proto');
            backend.saveCollection({ id: 'c', name: 'Greeter', description: '', items: [grpc] });
            const file = fs.readdirSync(path.join(root, 'collections'))[0];
            const written = JSON.parse(fs.readFileSync(path.join(root, 'collections', file), 'utf8'));
            expect(written.items[0].data.protoPath).toBe('proto/greeter.proto');
            const [read] = backend.listCollections();
            expect((read.items[0] as CollectionGrpc).data.protoPath).toBe(grpc.data.protoPath);
            backend.close();
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
