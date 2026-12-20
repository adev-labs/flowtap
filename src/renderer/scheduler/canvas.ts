import { NodeType, StepStatus, WorkflowLink, WorkflowNode } from '../../shared/scheduler';
import { createId, defaultNodeData, newAssertion } from '../../shared/scheduler-defaults';
import { h, mount, rafThrottle } from '../components/dom';
import { icon } from '../components/icons';
import { hasInput, NODE_KINDS, nodeSummary, outputPorts, PALETTE } from './nodes';
import { store } from './state';
import { contextMenu, MenuItem } from '../components/ui';
import { shortcut } from '../components/shortcuts';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MIN_ZOOM = 0.25;
/** Room the node palette takes at the canvas' left edge. */
const PALETTE_INSET = 56;
const MAX_ZOOM = 2;
const GRID = 20;
const DEFAULT_WIDTH = 240;

export const NODE_DRAG_TYPE = 'application/x-flowtap-node';
export const REQUEST_DRAG_TYPE = 'application/x-flowtap-request';

interface Viewport {
    x: number;
    y: number;
    zoom: number;
}

type Drag =
    | { kind: 'pan'; startX: number; startY: number; origin: Viewport }
    | { kind: 'move'; startX: number; startY: number; origins: Map<string, { x: number; y: number }>; moved: boolean }
    | { kind: 'resize'; nodeId: string; startX: number; startY: number; width: number; height: number }
    | { kind: 'link'; from: string; port: string; path: SVGPathElement }
    | { kind: 'marquee'; startX: number; startY: number; box: HTMLDivElement; additive: string[] };

export interface CanvasCallbacks {
    runFrom(nodeId: string): void;
    /** Runs just this node, to try it out. */
    runOnly(nodeId: string): void;
    addFromCollection(collectionId: string, itemId: string, x: number, y: number): void;
}

function snap(value: number): number {
    return Math.round(value / GRID) * GRID;
}

export default class Canvas {
    readonly el: HTMLDivElement;
    private world: HTMLDivElement;
    private linkLayer: SVGSVGElement;
    private nodeLayer: HTMLDivElement;
    private frameLayer: HTMLDivElement;
    private zoomLabel: HTMLSpanElement;
    private viewport: Viewport = { x: 0, y: 0, zoom: 1 };
    private frameRequested = false;
    private saveTimer = 0;
    private drag: Drag | null = null;
    private nodeEls = new Map<string, HTMLDivElement>();
    private stepStatus = new Map<string, StepStatus>();
    private activeNodes = new Set<string>();
    private spaceHeld = false;

    constructor(private callbacks: CanvasCallbacks) {
        this.linkLayer = document.createElementNS(SVG_NS, 'svg');
        this.linkLayer.classList.add('link-layer');
        this.frameLayer = h('div', { class: 'frame-layer' });
        this.nodeLayer = h('div', { class: 'node-layer' });
        this.world = h('div', { class: 'canvas-world' }, this.frameLayer, this.linkLayer as unknown as HTMLElement, this.nodeLayer);
        this.zoomLabel = h('span', { class: 'zoom-label' }, '100%');
        this.el = h('div', { class: 'canvas', tabindex: '0' },
            this.world,
            h('div', { class: 'canvas-controls' },
                h('button', { class: 'icon-btn', title: 'Zoom out', onClick: () => this.zoomBy(1 / 1.2) }, '−'),
                this.zoomLabel,
                h('button', { class: 'icon-btn', title: 'Zoom in', onClick: () => this.zoomBy(1.2) }, '+'),
                h('button', { class: 'icon-btn', title: 'Fit to screen (F)', onClick: () => this.fit() }, icon('fit', 14))
            ),
            h('div', { class: 'canvas-hint' }, 'Drag to pan · Shift-drag to select · Double-click to add a node')
        );

        this.el.addEventListener('mousedown', event => this.onMouseDown(event));
        this.el.addEventListener('wheel', event => this.onWheel(event), { passive: false });
        this.el.addEventListener('dblclick', event => {
            if (event.target === this.el || event.target === this.world || this.frameLayer.contains(event.target as Node)) this.showAddMenu(event);
        });
        this.el.addEventListener('contextmenu', event => {
            event.preventDefault();
            const nodeEl = (event.target as HTMLElement).closest<HTMLElement>('.node');
            if (nodeEl) this.showNodeMenu(nodeEl.dataset.id!, event);
            else if (!(event.target as Element).closest('.link-hit')) this.showAddMenu(event);
        });
        this.el.addEventListener('dragover', event => {
            if (event.dataTransfer?.types.some(t => t === NODE_DRAG_TYPE || t === REQUEST_DRAG_TYPE)) {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'copy';
            }
        });
        this.el.addEventListener('drop', event => this.onDrop(event));
        window.addEventListener('mousemove', event => this.onMouseMove(event));
        window.addEventListener('mouseup', event => this.onMouseUp(event));
        window.addEventListener('keydown', event => {
            if (event.code === 'Space' && !(event.target as HTMLElement).closest('input, textarea, .cm-editor')) this.spaceHeld = true;
        });
        window.addEventListener('keyup', event => { if (event.code === 'Space') this.spaceHeld = false; });

        store.on('workflow', () => this.render());
        store.on('node', id => id && this.renderNode(id));
        store.on('selection', () => this.renderSelection());
        store.on('runs', () => this.renderRunState());
        store.on('context', () => this.render());
    }

    // ── Coordinates ─────────────────────────────────────────────────────────

    toWorld(clientX: number, clientY: number): { x: number; y: number } {
        const rect = this.el.getBoundingClientRect();
        return { x: (clientX - rect.left - this.viewport.x) / this.viewport.zoom, y: (clientY - rect.top - this.viewport.y) / this.viewport.zoom };
    }

    /** Pans the view, if needed, so the node is in sight and clear of the palette. */
    reveal(nodeId: string): void {
        const el = this.nodeEls.get(nodeId);
        if (!el) return;
        const margin = 24;
        const view = this.el.getBoundingClientRect();
        const palette = this.el.parentElement?.querySelector<HTMLElement>('.palette:not([hidden])')?.getBoundingClientRect();
        const left = Math.max(view.left, palette ? palette.right : view.left) + margin;
        const right = view.right - margin;
        const top = view.top + margin;
        const bottom = view.bottom - margin;
        const rect = el.getBoundingClientRect();
        // A node wider or taller than the view shows its top left corner.
        const dx = rect.left < left || rect.width > right - left ? left - rect.left : rect.right > right ? right - rect.right : 0;
        const dy = rect.top < top || rect.height > bottom - top ? top - rect.top : rect.bottom > bottom ? bottom - rect.bottom : 0;
        if (!dx && !dy) return;
        this.viewport = { ...this.viewport, x: this.viewport.x + dx, y: this.viewport.y + dy };
        this.applyViewport();
    }

    center(): { x: number; y: number } {
        const rect = this.el.getBoundingClientRect();
        return this.toWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
    }

    /** Draws the viewport on the next frame; wheel events arrive faster than frames. */
    private applyViewport(): void {
        if (this.frameRequested) return;
        this.frameRequested = true;
        requestAnimationFrame(() => {
            this.frameRequested = false;
            const { x, y, zoom } = this.viewport;
            this.world.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
            this.el.style.backgroundSize = `${GRID * zoom}px ${GRID * zoom}px`;
            this.el.style.backgroundPosition = `${x}px ${y}px`;
            this.zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
            this.saveViewportSoon();
        });
    }

    private saveViewportSoon(): void {
        clearTimeout(this.saveTimer);
        const workflowId = store.workflow?.id;
        const viewport = this.viewport;
        this.saveTimer = window.setTimeout(() => {
            if (workflowId) localStorage.setItem(`scheduler.viewport.${workflowId}`, JSON.stringify(viewport));
        }, 300);
    }

    private zoomAt(factor: number, clientX: number, clientY: number): void {
        const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.viewport.zoom * factor));
        const rect = this.el.getBoundingClientRect();
        const px = clientX - rect.left;
        const py = clientY - rect.top;
        this.viewport = {
            zoom,
            x: px - ((px - this.viewport.x) / this.viewport.zoom) * zoom,
            y: py - ((py - this.viewport.y) / this.viewport.zoom) * zoom
        };
        this.applyViewport();
    }

    zoomBy(factor: number): void {
        const rect = this.el.getBoundingClientRect();
        this.zoomAt(factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
    }

    fit(): void {
        const nodes = store.workflow?.nodes || [];
        const rect = this.el.getBoundingClientRect();
        if (!nodes.length || !rect.width) {
            this.viewport = { x: 0, y: 0, zoom: 1 };
            this.applyViewport();
            return;
        }
        const bounds = nodes.reduce((b, n) => {
            const el = this.nodeEls.get(n.id);
            const width = el?.offsetWidth || n.width || DEFAULT_WIDTH;
            const height = el?.offsetHeight || n.height || 80;
            return { minX: Math.min(b.minX, n.x), minY: Math.min(b.minY, n.y), maxX: Math.max(b.maxX, n.x + width), maxY: Math.max(b.maxY, n.y + height) };
        }, { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
        const padding = 80;
        const width = rect.width - PALETTE_INSET;
        const zoom = Math.min(1.1, Math.max(MIN_ZOOM, Math.min((width - padding * 2) / (bounds.maxX - bounds.minX), (rect.height - padding * 2) / (bounds.maxY - bounds.minY))));
        this.viewport = {
            zoom,
            x: PALETTE_INSET + (width - (bounds.maxX - bounds.minX) * zoom) / 2 - bounds.minX * zoom,
            y: (rect.height - (bounds.maxY - bounds.minY) * zoom) / 2 - bounds.minY * zoom
        };
        this.applyViewport();
    }

    restoreViewport(): void {
        const saved = store.workflow && localStorage.getItem(`scheduler.viewport.${store.workflow.id}`);
        if (saved) {
            try {
                this.viewport = JSON.parse(saved);
                this.applyViewport();
                return;
            } catch {
                // Fall through to fitting the workflow.
            }
        }
        requestAnimationFrame(() => this.fit());
    }

    // ── Rendering ───────────────────────────────────────────────────────────

    render(): void {
        const workflow = store.workflow;
        this.nodeEls.clear();
        if (!workflow) {
            mount(this.nodeLayer);
            mount(this.frameLayer);
            this.linkLayer.replaceChildren();
            return;
        }
        const frames: HTMLElement[] = [];
        const nodes: HTMLElement[] = [];
        for (const node of workflow.nodes) {
            const el = this.buildNode(node);
            this.nodeEls.set(node.id, el);
            (node.type === 'frame' ? frames : nodes).push(el);
        }
        mount(this.frameLayer, ...frames);
        mount(this.nodeLayer, ...nodes);
        this.renderLinks();
        this.renderSelection();
        this.renderRunState();
    }

    private renderNode(id: string): void {
        const node = store.node(id);
        const old = this.nodeEls.get(id);
        if (!node || !old) return this.render();
        const el = this.buildNode(node);
        old.replaceWith(el);
        this.nodeEls.set(id, el);
        this.renderLinks();
        this.renderSelection();
        this.renderRunState();
    }

    private buildNode(node: WorkflowNode): HTMLDivElement {
        const kind = NODE_KINDS[node.type];
        const style: Record<string, string> = { left: `${node.x}px`, top: `${node.y}px`, '--node-color': node.color || kind.color };

        if (node.type === 'frame' || node.type === 'note') {
            style.width = `${node.width || (node.type === 'frame' ? 480 : 220)}px`;
            style.height = `${node.height || (node.type === 'frame' ? 300 : 140)}px`;
            return h('div', { class: ['node', `node-${node.type}`], dataset: { id: node.id }, style },
                h('div', { class: 'annotation-title' }, node.type === 'frame' ? node.name : null),
                node.type === 'note' ? h('div', { class: 'note-text' }, node.data.text || 'Empty note') : null,
                h('div', { class: 'resize-handle', dataset: { resize: node.id } })
            );
        }

        const ports = outputPorts(node);
        const branched = ports.length > 1 || ports.some(p => p.label);
        if (node.width) style.width = `${node.width}px`;
        return h('div', { class: ['node', `node-${node.type}`, node.disabled && 'node-disabled'], dataset: { id: node.id }, style },
            h('div', { class: 'node-header' },
                h('span', { class: 'node-icon' }, icon(kind.icon, 14)),
                h('span', { class: 'node-title', title: node.name }, node.name),
                node.disabled ? h('span', { class: 'node-flag' }, 'off') : null,
                h('span', { class: 'node-status' }),
                node.type === 'start' ? h('button', {
                    class: 'node-run', title: 'Run workflow', onMousedown: (e: Event) => e.stopPropagation(),
                    onClick: (e: Event) => { e.stopPropagation(); this.callbacks.runFrom(node.id); }
                }, icon('play', 12)) : null
            ),
            h('div', { class: 'node-body' }, ...nodeSummary(node).map(line => h('div', { class: ['node-line', line.mono && 'mono', line.muted && 'muted'] },
                line.badge ? h('span', { class: `method-badge method-${line.badge.toLowerCase()}` }, line.badge) : null,
                h('span', { class: 'node-line-text' }, line.text)))),
            hasInput(node) ? h('div', { class: 'port port-in', dataset: { port: 'in' } }) : null,
            branched
                ? h('div', { class: 'node-branches' }, ...ports.map(port => h('div', { class: ['branch-row', port.tone && `tone-${port.tone}`] },
                    h('span', null, port.label || port.id),
                    h('div', { class: 'port port-out', dataset: { port: port.id } }))))
                : ports.map(port => h('div', { class: 'port port-out port-out-single', dataset: { port: port.id } }))[0] || null
        );
    }

    private portCenter(nodeId: string, port: string): { x: number; y: number } | null {
        const el = this.nodeEls.get(nodeId);
        const portEl = el?.querySelector<HTMLElement>(port === 'in' ? '.port-in' : `.port-out[data-port="${CSS.escape(port)}"]`);
        if (!portEl) return null;
        // Layout offsets, not screen rectangles: they do not depend on the viewport transform,
        // which may change in the same frame, as when another workflow opens with its own view.
        let x = portEl.offsetWidth / 2;
        let y = portEl.offsetHeight / 2;
        for (let current: HTMLElement | null = portEl; current && current !== this.world; current = current.offsetParent as HTMLElement | null) {
            x += current.offsetLeft;
            y += current.offsetTop;
        }
        return { x, y };
    }

    private static curve(a: { x: number; y: number }, b: { x: number; y: number }): string {
        const dx = Math.max(40, Math.abs(b.x - a.x) / 2);
        return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
    }

    private renderLinks = rafThrottle(() => {
        const workflow = store.workflow;
        this.linkLayer.replaceChildren();
        if (!workflow) return;
        for (const link of workflow.links) {
            const from = this.portCenter(link.from, link.fromPort);
            const to = this.portCenter(link.to, 'in');
            if (!from || !to) continue;
            const d = Canvas.curve(from, to);
            const group = document.createElementNS(SVG_NS, 'g');
            group.dataset.id = link.id;
            group.classList.add('link');
            const hit = document.createElementNS(SVG_NS, 'path');
            hit.setAttribute('d', d);
            hit.classList.add('link-hit');
            const path = document.createElementNS(SVG_NS, 'path');
            path.setAttribute('d', d);
            path.classList.add('link-path');
            group.append(hit, path);
            hit.addEventListener('mousedown', event => {
                event.stopPropagation();
                store.select([], link.id);
            });
            hit.addEventListener('contextmenu', event => {
                event.preventDefault();
                event.stopPropagation();
                store.select([], link.id);
                contextMenu(event, [{ label: 'Delete connection', icon: 'trash', danger: true, onClick: () => this.deleteLinks([link.id]) }]);
            });
            this.linkLayer.appendChild(group);
        }
        this.renderSelection();
    });

    private renderSelection(): void {
        for (const [id, el] of this.nodeEls) el.classList.toggle('selected', store.selectedNodeIds.includes(id));
        this.linkLayer.querySelectorAll<SVGGElement>('.link').forEach(group => {
            group.classList.toggle('selected', group.dataset.id === store.selectedLinkId);
        });
    }

    private renderRunState(): void {
        const run = store.runs.find(r => r.id === store.shownRunId && r.workflowId === store.workflow?.id);
        this.stepStatus.clear();
        this.activeNodes = new Set(run?.activeNodeIds || []);
        for (const step of run?.steps || []) this.stepStatus.set(step.nodeId, step.status);
        for (const [id, el] of this.nodeEls) {
            const status = this.activeNodes.has(id) ? 'running' : this.stepStatus.get(id);
            el.dataset.status = status || '';
            const badge = el.querySelector('.node-status');
            if (!badge) continue;
            badge.replaceChildren();
            if (status === 'passed' || status === 'done') badge.appendChild(icon('check', 13));
            else if (status === 'failed' || status === 'error') badge.appendChild(icon('alert', 13));
        }
        const flowing = new Set(run?.status === 'running' ? run.activeNodeIds : []);
        this.linkLayer.querySelectorAll<SVGGElement>('.link').forEach(group => {
            const link = store.workflow?.links.find(l => l.id === group.dataset.id);
            group.classList.toggle('active', !!link && flowing.has(link.to) && this.stepStatus.has(link.from));
        });
    }

    // ── Mouse interaction ───────────────────────────────────────────────────

    private onMouseDown(event: MouseEvent): void {
        if (event.button === 2) return;
        const target = event.target as HTMLElement;
        this.el.focus({ preventScroll: true });

        if (event.button === 1 || this.spaceHeld) {
            event.preventDefault();
            this.drag = { kind: 'pan', startX: event.clientX, startY: event.clientY, origin: { ...this.viewport } };
            this.el.classList.add('panning');
            return;
        }

        const resizeId = target.dataset.resize;
        if (resizeId) {
            event.stopPropagation();
            const node = store.node(resizeId);
            const el = this.nodeEls.get(resizeId);
            if (node && el) this.drag = { kind: 'resize', nodeId: resizeId, startX: event.clientX, startY: event.clientY, width: el.offsetWidth, height: el.offsetHeight };
            return;
        }

        if (target.classList.contains('port-out')) {
            event.stopPropagation();
            const nodeId = target.closest<HTMLElement>('.node')!.dataset.id!;
            const path = document.createElementNS(SVG_NS, 'path');
            path.classList.add('link-path', 'link-draft');
            this.linkLayer.appendChild(path);
            this.drag = { kind: 'link', from: nodeId, port: target.dataset.port!, path };
            return;
        }

        const nodeEl = target.closest<HTMLElement>('.node');
        if (nodeEl) {
            const id = nodeEl.dataset.id!;
            const node = store.node(id);
            if (!node) return;
            if (event.shiftKey || event.metaKey || event.ctrlKey) {
                const selected = store.selectedNodeIds.includes(id)
                    ? store.selectedNodeIds.filter(n => n !== id)
                    : [...store.selectedNodeIds, id];
                store.select(selected);
            } else if (!store.selectedNodeIds.includes(id)) {
                store.select([id]);
            } else if (store.editor?.kind !== 'node' || store.editor.nodeId !== id) {
                store.edit({ kind: 'node', nodeId: id });
            }
            const moving = new Set(store.selectedNodeIds);
            // Moving a frame carries the nodes inside it.
            for (const selectedId of store.selectedNodeIds) {
                const selected = store.node(selectedId);
                if (selected?.type === 'frame') this.nodesInside(selected).forEach(n => moving.add(n.id));
            }
            const origins = new Map<string, { x: number; y: number }>();
            for (const movingId of moving) {
                const n = store.node(movingId);
                if (n) origins.set(movingId, { x: n.x, y: n.y });
            }
            this.drag = { kind: 'move', startX: event.clientX, startY: event.clientY, origins, moved: false };
            return;
        }

        if (event.shiftKey) {
            const box = h('div', { class: 'marquee' });
            this.el.appendChild(box);
            this.drag = { kind: 'marquee', startX: event.clientX, startY: event.clientY, box, additive: [...store.selectedNodeIds] };
            return;
        }

        store.select([]);
        this.drag = { kind: 'pan', startX: event.clientX, startY: event.clientY, origin: { ...this.viewport } };
        this.el.classList.add('panning');
    }

    private nodesInside(frame: WorkflowNode): WorkflowNode[] {
        const width = frame.width || 480;
        const height = frame.height || 300;
        return (store.workflow?.nodes || []).filter(n => n.id !== frame.id && n.x >= frame.x && n.y >= frame.y && n.x <= frame.x + width && n.y <= frame.y + height);
    }

    private onMouseMove(event: MouseEvent): void {
        const drag = this.drag;
        if (!drag) return;
        const zoom = this.viewport.zoom;
        switch (drag.kind) {
            case 'pan':
                this.viewport = { ...drag.origin, x: drag.origin.x + event.clientX - drag.startX, y: drag.origin.y + event.clientY - drag.startY };
                this.applyViewport();
                break;
            case 'move': {
                const dx = (event.clientX - drag.startX) / zoom;
                const dy = (event.clientY - drag.startY) / zoom;
                if (!drag.moved && Math.hypot(dx, dy) < 3) return;
                if (!drag.moved) {
                    drag.moved = true;
                    store.change(() => undefined);
                }
                for (const [id, origin] of drag.origins) {
                    const node = store.node(id);
                    const el = this.nodeEls.get(id);
                    if (!node || !el) continue;
                    node.x = snap(origin.x + dx);
                    node.y = snap(origin.y + dy);
                    el.style.left = `${node.x}px`;
                    el.style.top = `${node.y}px`;
                }
                this.renderLinks();
                break;
            }
            case 'resize': {
                const node = store.node(drag.nodeId);
                const el = this.nodeEls.get(drag.nodeId);
                if (!node || !el) return;
                node.width = Math.max(160, snap(drag.width + (event.clientX - drag.startX) / zoom));
                node.height = Math.max(80, snap(drag.height + (event.clientY - drag.startY) / zoom));
                el.style.width = `${node.width}px`;
                el.style.height = `${node.height}px`;
                break;
            }
            case 'link': {
                const from = this.portCenter(drag.from, drag.port);
                if (from) drag.path.setAttribute('d', Canvas.curve(from, this.toWorld(event.clientX, event.clientY)));
                const over = (event.target as HTMLElement).closest?.('.node');
                this.nodeLayer.querySelectorAll('.link-target').forEach(el => el.classList.remove('link-target'));
                if (over && (over as HTMLElement).dataset.id !== drag.from && over.querySelector('.port-in')) over.classList.add('link-target');
                break;
            }
            case 'marquee': {
                const rect = this.el.getBoundingClientRect();
                const left = Math.min(drag.startX, event.clientX);
                const top = Math.min(drag.startY, event.clientY);
                const width = Math.abs(event.clientX - drag.startX);
                const height = Math.abs(event.clientY - drag.startY);
                Object.assign(drag.box.style, { left: `${left - rect.left}px`, top: `${top - rect.top}px`, width: `${width}px`, height: `${height}px` });
                const a = this.toWorld(left, top);
                const b = this.toWorld(left + width, top + height);
                const inside = (store.workflow?.nodes || []).filter(n => {
                    const el = this.nodeEls.get(n.id);
                    const w = el?.offsetWidth || DEFAULT_WIDTH;
                    const hgt = el?.offsetHeight || 80;
                    return n.x < b.x && n.x + w > a.x && n.y < b.y && n.y + hgt > a.y;
                }).map(n => n.id);
                store.selectedNodeIds = Array.from(new Set([...drag.additive, ...inside]));
                this.renderSelection();
                break;
            }
        }
    }

    private onMouseUp(event: MouseEvent): void {
        const drag = this.drag;
        this.drag = null;
        this.el.classList.remove('panning');
        if (!drag) return;
        switch (drag.kind) {
            case 'move':
                if (drag.moved) store.saveWorkflow();
                break;
            case 'resize':
                store.saveWorkflow();
                break;
            case 'link': {
                drag.path.remove();
                this.nodeLayer.querySelectorAll('.link-target').forEach(el => el.classList.remove('link-target'));
                const targetEl = (event.target as HTMLElement).closest?.<HTMLElement>('.node');
                const to = targetEl?.dataset.id;
                const toNode = to ? store.node(to) : undefined;
                if (to && toNode && to !== drag.from && hasInput(toNode)) this.connect(drag.from, drag.port, to);
                break;
            }
            case 'marquee':
                drag.box.remove();
                store.select(store.selectedNodeIds);
                break;
        }
    }

    private onWheel(event: WheelEvent): void {
        event.preventDefault();
        if (event.ctrlKey || event.metaKey) {
            this.zoomAt(Math.exp(-event.deltaY * 0.01), event.clientX, event.clientY);
        } else {
            this.viewport = { ...this.viewport, x: this.viewport.x - event.deltaX, y: this.viewport.y - event.deltaY };
            this.applyViewport();
        }
    }

    private onDrop(event: DragEvent): void {
        event.preventDefault();
        const point = this.toWorld(event.clientX, event.clientY);
        const nodeType = event.dataTransfer?.getData(NODE_DRAG_TYPE);
        if (nodeType) {
            this.addNode(nodeType as NodeType, point.x, point.y);
            return;
        }
        const request = event.dataTransfer?.getData(REQUEST_DRAG_TYPE);
        if (request) {
            const { collectionId, itemId } = JSON.parse(request);
            this.callbacks.addFromCollection(collectionId, itemId, snap(point.x), snap(point.y));
        }
    }

    // ── Editing ─────────────────────────────────────────────────────────────

    addNode(type: NodeType, x?: number, y?: number, preset?: Partial<WorkflowNode>): WorkflowNode | null {
        if (!store.workflow) return null;
        const at = x === undefined || y === undefined ? this.center() : { x, y };
        const kind = NODE_KINDS[type];
        const count = store.workflow.nodes.filter(n => n.type === type).length;
        const node = {
            id: createId(),
            type,
            name: count ? `${kind.label} ${count + 1}` : kind.label,
            x: snap(at.x - (type === 'frame' ? 0 : DEFAULT_WIDTH / 2)),
            y: snap(at.y - 30),
            data: defaultNodeData(type),
            ...preset
        } as WorkflowNode;
        if (node.type === 'request' && !preset) node.data.assertions = [newAssertion()];
        store.change(workflow => workflow.nodes.push(node));
        store.select([node.id]);
        return node;
    }

    connect(from: string, port: string, to: string): void {
        if (store.workflow?.links.some(l => l.from === from && l.fromPort === port && l.to === to)) return;
        const link: WorkflowLink = { id: createId(), from, fromPort: port, to };
        store.change(workflow => workflow.links.push(link));
    }

    deleteLinks(ids: string[]): void {
        store.change(workflow => { workflow.links = workflow.links.filter(l => !ids.includes(l.id)); });
        store.select([]);
    }

    deleteSelection(): void {
        if (store.selectedLinkId) return this.deleteLinks([store.selectedLinkId]);
        const ids = store.selectedNodeIds.filter(id => store.node(id)?.type !== 'start');
        if (!ids.length) return;
        store.change(workflow => {
            workflow.nodes = workflow.nodes.filter(n => !ids.includes(n.id));
            workflow.links = workflow.links.filter(l => !ids.includes(l.from) && !ids.includes(l.to));
        });
        store.select([]);
    }

    /** Copies nodes with the links between them, offset so the copy is visible. */
    duplicate(nodes: WorkflowNode[], offset = 40): void {
        if (!store.workflow || !nodes.length) return;
        const idMap = new Map<string, string>();
        const copies = nodes.filter(n => n.type !== 'start').map(n => {
            const id = createId();
            idMap.set(n.id, id);
            return { ...JSON.parse(JSON.stringify(n)), id, x: n.x + offset, y: n.y + offset } as WorkflowNode;
        });
        const links = (store.workflow.links || [])
            .filter(l => idMap.has(l.from) && idMap.has(l.to))
            .map(l => ({ ...l, id: createId(), from: idMap.get(l.from)!, to: idMap.get(l.to)! }));
        store.change(workflow => {
            workflow.nodes.push(...copies);
            workflow.links.push(...links);
        });
        store.select(copies.map(c => c.id));
    }

    private showAddMenu(event: MouseEvent): void {
        const point = this.toWorld(event.clientX, event.clientY);
        const items: MenuItem[] = PALETTE.map(type => ({
            label: NODE_KINDS[type].label,
            icon: NODE_KINDS[type].icon,
            onClick: () => this.addNode(type, point.x + DEFAULT_WIDTH / 2, point.y + 30)
        }));
        contextMenu({ x: event.clientX, y: event.clientY }, items);
    }

    private showNodeMenu(id: string, event: MouseEvent): void {
        const node = store.node(id);
        if (!node) return;
        if (!store.selectedNodeIds.includes(id)) store.select([id]);
        const annotation = NODE_KINDS[node.type].annotation;
        contextMenu({ x: event.clientX, y: event.clientY }, [
            ...(!annotation ? [{ label: 'Run from here', icon: 'play' as const, onClick: () => this.callbacks.runFrom(id) }] : []),
            ...(!annotation && node.type !== 'start' ? [{ label: 'Run only this node', icon: 'play' as const, onClick: () => this.callbacks.runOnly(id) }] : []),
            { label: 'Duplicate', icon: 'copy', shortcut: shortcut('Mod+D'), disabled: node.type === 'start', onClick: () => this.duplicate(store.selectedNodeIds.map(n => store.node(n)!).filter(Boolean)) },
            ...(!annotation && node.type !== 'start' ? [{
                label: node.disabled ? 'Enable' : 'Disable',
                icon: node.disabled ? 'eye' as const : 'eyeOff' as const,
                onClick: () => {
                    store.changeNode(id, n => { n.disabled = !n.disabled; });
                    store.emit('editor');
                }
            }] : []),
            'separator',
            { label: 'Delete', icon: 'trash', danger: true, shortcut: '⌫', disabled: node.type === 'start', onClick: () => this.deleteSelection() }
        ]);
    }
}
