import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowLeft, PanelsTopLeft, Check, ChevronDown, Copy, FileUp, Focus, FolderOpen, GitFork, LayoutGrid, LoaderCircle,
  Minus, Plus, RotateCcw, Save, Search, Share2, SlidersHorizontal, Trash2, UserRound, X, Zap,
} from 'lucide-react';
import { NodeParameters } from './WorkflowNodeParameters';
import { nodeAccessLabel } from './NodeAccessPanel';
import { WorkflowShareModal } from './WorkflowShareModal';
import { canLearnWorkflowSop } from '../../electron/core/workflowCatalog.ts';
import {
  autoLayoutWorkflowGraph, BUILTIN_WORKFLOW_TEMPLATES, makeWorkflowNode, toLibraryNode, MAX_WORKFLOW_SHARE_SIZE,
  getNodeSockets, executionKind, portCompatible, validateWorkflowGraph, WORKFLOW_NODES, WORKFLOW_PORTS,
  type WorkflowEdge, type WorkflowGraph, type WorkflowNode, type WorkflowNodeConfig, type WorkflowNodeKind,
  type WorkflowNodeRunState, type WorkflowSocket,
} from '../../electron/core/workflowGraph.ts';
import type { ModelSpec, TaskRun } from '../types/ipc';
import { nodeConfigurationSummary, WorkflowNodeSwitch } from './WorkflowNodeSwitch';
import './WorkflowCanvas.css';

export type WorkspaceView = 'dialogue' | 'canvas' | 'split';

interface Point { x: number; y: number }
interface View extends Point { zoom: number }
interface WireStart { node: WorkflowNode; port: WorkflowSocket }
interface Wire extends WireStart { point: Point; snap?: Point }
interface Menu { at: Point; world: Point; source?: WireStart }
type ShareImport = { mode: 'import-node' | 'import-workflow'; raw: string; at: Point };
interface Drag {
  kind: 'pan' | 'node' | 'wire';
  start: Point;
  origin: Point;
  nodeId?: string;
  dragged?: boolean;
  pointer: number;
}
interface Props {
  graph: WorkflowGraph;
  run: TaskRun | null;
  models: ModelSpec[];
  full: boolean;
  repoPath: string;
  instruction: string;
  launching: boolean;
  library: WorkflowNode[];
  onUpdateLibrary: (nodes: WorkflowNode[]) => Promise<void>;
  onChange: (graph: WorkflowGraph) => void;
  onActivate: (graph: WorkflowGraph) => void;
  onImport: (graph: WorkflowGraph, warnings: string[]) => void;
  onOpenImport: () => void;
  onResourcesImported: () => void;
  onOpenShare: () => void;
  onCaptureSop: () => void;
  onRerunNode: (nodeId: string) => Promise<unknown>;
  onSave: (graph: WorkflowGraph) => Promise<void>;
  onPickRepo: () => void;
  onInstruction: (value: string) => void;
  onLaunch: () => void;
  onView: (view: WorkspaceView) => void;
  onApprove: (replan?: boolean) => void;
  onArbitrate: (retry: boolean) => void;
}

const WIDTH = 270;
const PORT_TOP = 55;
const PORT_STEP = 28;
const NODE_DRAG_THRESHOLD = 4;
const INITIAL_VIEW: View = { x: 38, y: 80, zoom: 0.86 };
const initialView = (graph: WorkflowGraph): View => {
  const task = graph.nodes.find((node) => node.kind === 'task_input') ?? graph.nodes[0];
  return task ? { x: 52 - task.x * INITIAL_VIEW.zoom, y: 138 - task.y * INITIAL_VIEW.zoom, zoom: INITIAL_VIEW.zoom }
    : INITIAL_VIEW;
};
const clamp = (num: number, min: number, max: number) => Math.min(max, Math.max(min, num));
const kindEntries = Object.entries(WORKFLOW_NODES) as Array<[WorkflowNodeKind, typeof WORKFLOW_NODES[WorkflowNodeKind]]>;
const newId = () => crypto.randomUUID();
const supportsFiles = (types: readonly string[]) => types.includes('Files');
function isDroppedNodePackage(fileName: string, raw: string): boolean {
  const text = raw.trimStart();
  if (/\.trio-node\.json$/i.test(fileName) || text.startsWith('TRIONODE1:')) return true;
  if (!text.startsWith('{')) return false;
  try { return ['trio.node.v1','trio.node.v2'].includes(JSON.parse(text)?.format); }
  catch { return false; } // The import codec supplies the validation error.
}
const blockedBrowserInput = (target: EventTarget | null) =>
  target instanceof Element && Boolean(target.closest('input, textarea, select, button, [contenteditable]'));
const tone = (node: WorkflowNode) => WORKFLOW_PORTS[node.config.accentColor ?? WORKFLOW_NODES[node.kind].color].color;
function compactNodeHeight(node: WorkflowNode, footer: boolean) {
  const { inputs, outputs } = getNodeSockets(node);
  return (node.config.subtitle ? 20 : 0) + Math.max(145, 73 + PORT_STEP * Math.max(inputs.length, outputs.length) + (footer ? 24 : 0));
}
const pointAtPort = (node: WorkflowNode, direction: 'in' | 'out', portId: string): Point => {
  const def = getNodeSockets(node);
  const ports = direction === 'in' ? def.inputs : def.outputs;
  return { x: node.x + (direction === 'out' ? WIDTH - 1 : 1),
    y: node.y + PORT_TOP + PORT_STEP * Math.max(0, ports.findIndex((port) => port.id === portId)) };
};
const wirePath = (a: Point, b: Point) => {
  const span = Math.max(48, Math.min(260, Math.abs(b.x - a.x) * 0.5 + Math.abs(b.y - a.y) * 0.12));
  return `M ${a.x} ${a.y} C ${a.x + span} ${a.y}, ${b.x - span} ${b.y}, ${b.x} ${b.y}`;
};

function statusText(node: WorkflowNode, state?: WorkflowNodeRunState) {
  if (node.kind === 'human_input' && state?.status === 'waiting') return node.config.requireHumanReply ? '待回复' : '待确认';
  if (node.kind === 'human_input' && state?.status === 'passed') return '✓ 已确认';
  if (state?.status === 'running') return '运行中…';
  if (state?.status === 'skipped') return '未执行验证';
  if (state?.status === 'waived') return '人工豁免';
  if (state?.status === 'passed') return `✓ 已通过${state.durationMs === undefined ? '' : ` · ${(state.durationMs / 1000).toFixed(1)}s`}`;
  if (state?.status === 'reworking') return `↻ 打回第 ${state.attempt ?? 1} 轮`;
  if (state?.status === 'waiting') return '⏸ 待确认';
  if (state?.status === 'failed') return '有阻断项';
  if (node.bypassed || state?.status === 'bypassed') return '已旁路';
  if (executionKind(node) === 'tool_agent') return '等待调用';
  return state ? '待运行' : '';
}

export function WorkflowCanvas(props: Props) {
  const { graph, run, models, onChange } = props;
  const root = useRef<HTMLDivElement>(null);
  const canvasDrag = useRef<Drag | null>(null);
  const latestWire = useRef<Wire | null>(null);
  const space = useRef(false);
  const dropDepth = useRef(0);
  const [view, setView] = useState<View>(() => initialView(graph));
  const [selection, setSelection] = useState<{ type: 'node' | 'edge'; id: string }>();
  const [menu, setMenu] = useState<Menu>();
  const [query, setQuery] = useState('');
  const [wire, setWire] = useState<Wire | null>(null);
  const [nodeMenuId, setNodeMenuId] = useState<string>();
  const [editorNodeId, setEditorNodeId] = useState<string>();
  const [designOpen, setDesignOpen] = useState(false);
  const [drop, setDrop] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [rerunning, setRerunning] = useState(false);
  const [nodeModal, setNodeModal] = useState<'import-node' | WorkflowNode | ShareImport>();
  const [saving, setSaving] = useState(false);
  const [savingNode, setSavingNode] = useState(false);
  const [size, setSize] = useState({ width: 1, height: 1 });
  const readonly = Boolean(run);
  const nodes = useMemo(() => new Map(graph.nodes.map((node) => [node.id, node])), [graph.nodes]);

  useEffect(() => {
    const element = root.current!;
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!designOpen && !nodeMenuId) return;
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (!event.target.closest('.wf-design-control')) setDesignOpen(false);
      if (!event.target.closest('[data-node-switch-menu]')) setNodeMenuId(undefined);
    };
    window.addEventListener('pointerdown', outside);
    return () => window.removeEventListener('pointerdown', outside);
  }, [designOpen, nodeMenuId]);
  useEffect(() => {
    const keyup = (e: KeyboardEvent) => { if (e.code === 'Space') space.current = false; };
    const blur = () => { space.current = false; };
    window.addEventListener('keyup', keyup);
    window.addEventListener('blur', blur);
    return () => { window.removeEventListener('keyup', keyup); window.removeEventListener('blur', blur); };
  }, []);
  const position = (clientX: number, clientY: number): Point => {
    const rect = root.current!.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  };
  const world = ({ x, y }: Point): Point => ({ x: (x - view.x) / view.zoom, y: (y - view.y) / view.zoom });
  const zoomAt = (zoom: number, point: Point) => {
    const scale = clamp(zoom, 0.35, 2);
    const anchor = world(point);
    setView({ x: point.x - anchor.x * scale, y: point.y - anchor.y * scale, zoom: scale });
  };
  useEffect(() => {
    const element = root.current!;
    const wheel = (event: WheelEvent) => {
      if (blockedBrowserInput(event.target) || (event.target as HTMLElement).closest('.wf-details, .wf-palette, .wf-node-switch, .wf-editor-drawer, .wf-design-menu')) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      setView((current) => {
        const scale = clamp(current.zoom * Math.exp(-event.deltaY * (event.deltaMode ? 0.025 : 0.0014)), 0.35, 2);
        return { x: x - (x - current.x) * scale / current.zoom, y: y - (y - current.y) * scale / current.zoom, zoom: scale };
      });
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, []);

  const bounds = useMemo(() => {
    if (!graph.nodes.length) return { x: 0, y: 0, width: 800, height: 500 };
    const x = Math.min(...graph.nodes.map((node) => node.x)) - 30;
    const y = Math.min(...graph.nodes.map((node) => node.y)) - 30;
    return { x, y, width: Math.max(...graph.nodes.map((node) => node.x + WIDTH + 30)) - x,
      height: Math.max(...graph.nodes.map((node) => node.y +
        compactNodeHeight(node, Boolean(run?.nodeStates?.[node.id] || node.bypassed || executionKind(node) === 'tool_agent')) + 30)) - y };
  }, [graph.nodes, run?.nodeStates]);
  const fit = () => {
    const available = Math.max(160, size.height - 160);
    const zoom = clamp(Math.min((size.width - 48) / bounds.width, available / bounds.height), 0.35, 1.3);
    setView({ zoom, x: Math.max(20, (size.width - bounds.width * zoom) / 2) - bounds.x * zoom,
      y: Math.max(88, 72 + (available - bounds.height * zoom) / 2) - bounds.y * zoom });
  };
  const openMenu = (point: Point, source?: WireStart) => {
    if (readonly) return;
    setDesignOpen(false);
    setNodeMenuId(undefined);
    setQuery('');
    setMenu({ at: point, world: world(point), source });
  };
  const resetGraph = () => {
    const next = BUILTIN_WORKFLOW_TEMPLATES[0];
    props.onActivate(next);
    setMenu(undefined);
    setNodeMenuId(undefined);
    setEditorNodeId(undefined);
    setDesignOpen(false);
    setSelection(undefined);
    setView(initialView(next));
    setNotice(undefined);
  };
  const patchNode = (nodeId: string, patch: Partial<WorkflowNode>) =>
    onChange({ ...graph, nodes: graph.nodes.map((node) => node.id === nodeId ? { ...node, ...patch } : node) });
  const patchNodeConfig = (node: WorkflowNode, patch: Partial<WorkflowNodeConfig>) => {
    const next = { ...node, config: { ...node.config, ...patch } };
    const sockets = getNodeSockets(next);
    onChange({ ...graph, nodes: graph.nodes.map((n) => n.id === node.id ? next : n),
      edges: graph.edges.filter((e) => (e.source !== node.id || sockets.outputs.some((p) => p.id === e.sourcePort))
        && (e.target !== node.id || sockets.inputs.some((p) => p.id === e.targetPort))) });
  };
  const showNode = (id: string) => {
    setSelection({ type: 'node', id });
    if (readonly) return;
    setEditorNodeId(undefined);
    setMenu(undefined);
    setDesignOpen(false);
    setNodeMenuId(id);
  };
  const editNode = (id: string) => {
    setNodeMenuId(undefined);
    setDesignOpen(false);
    setEditorNodeId(id);
  };
  const duplicateNode = (node: WorkflowNode) => {
    const duplicate = { ...structuredClone(node), id: newId(), x: node.x + 36, y: node.y + 36 };
    onChange({ ...graph, nodes: [...graph.nodes, duplicate] });
    setSelection({ type: 'node', id: duplicate.id });
    if (editorNodeId === node.id) setEditorNodeId(duplicate.id);
    setDesignOpen(false);
  };
  const remove = (type: 'node' | 'edge', id: string) => {
    if (readonly) return;
    onChange({ ...graph, nodes: type === 'node' ? graph.nodes.filter((node) => node.id !== id) : graph.nodes,
      edges: graph.edges.filter((edge) => type === 'edge' ? edge.id !== id : edge.source !== id && edge.target !== id) });
    setSelection(undefined);
    setNodeMenuId(undefined);
    if (editorNodeId === id) setEditorNodeId(undefined);
    setDesignOpen(false);
  };
  const socketAvailable = (start: WireStart, node: WorkflowNode, port: WorkflowSocket) =>
    start.node.id !== node.id && portCompatible(start.port, port) &&
    !graph.edges.some((edge) => edge.target === node.id && edge.targetPort === port.id &&
      (!port.multi || (edge.source === start.node.id && edge.sourcePort === start.port.id)));
  const attach = (base: WorkflowGraph, start: WireStart, target: WorkflowNode, input: WorkflowSocket) => {
    const edge: WorkflowEdge = { id: newId(), source: start.node.id, sourcePort: start.port.id,
      target: target.id, targetPort: input.id };
    const next = { ...base, edges: [...base.edges, edge] };
    try { validateWorkflowGraph(next); onChange(next); }
    catch (error) { setNotice({ text: String(error), error: true }); }
  };
  function addNode(kind: WorkflowNodeKind, preset?: WorkflowNode, point?: Point) {
    const at = point ?? menu?.world ?? world({ x: size.width / 3, y: size.height / 3 });
    const node = preset ? { ...structuredClone(preset), id: newId(), ...at } : makeWorkflowNode(kind, newId(), at.x, at.y);
    const graphWithNode = { ...graph, nodes: [...graph.nodes, node] };
    const source = menu?.source;
    const port = source && getNodeSockets(node).inputs.find((input) => portCompatible(source.port, input));
    if (port && source) attach(graphWithNode, source, node, port);
    else onChange(graphWithNode);
    setSelection({ type: 'node', id: node.id });
    setMenu(undefined);
    setDesignOpen(false);
    return node;
  }
  const importNode = (node: WorkflowNode, warnings: string[], point?: Point) => {
    addNode(node.kind, node, point); setNodeModal(undefined);
    if (node.config.mcpBindings?.length) props.onResourcesImported();
    setNotice({ text: warnings.join(' ') || '节点已导入画布。' });
  };
  const updateLibrary = async (node: WorkflowNode, remove = false) => {
    if (savingNode) return;
    setSavingNode(true);
    try {
      const entry = remove ? node : await toLibraryNode(graph.id, node);
      const remaining = props.library.filter(item => item.id !== entry.id);
      await props.onUpdateLibrary(remove ? remaining : [...remaining, entry]);
      setNotice({ text: remove ? '节点已从本地库移除。' : '已存入我的节点库。' });
    } catch (error) { setNotice({ error: true, text: String(error) }); }
    finally { setSavingNode(false); }
  };
  const targetUnderPointer = (event: ReactPointerEvent) => {
    const element = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-wf-input]');
    const node = element?.dataset.nodeId && nodes.get(element.dataset.nodeId);
    const port = node && getNodeSockets(node).inputs.find((port) => port.id === element?.dataset.wfInput);
    return node && port ? { node, port } : undefined;
  };
  const capture = (e: ReactPointerEvent, kind: Drag['kind'], origin: Point, nodeId?: string) => {
    e.preventDefault();
    e.stopPropagation();
    root.current?.focus({ preventScroll: true });
    if (e.nativeEvent.isTrusted) root.current?.setPointerCapture(e.pointerId);
    canvasDrag.current = { kind, start: position(e.clientX, e.clientY), origin, nodeId, pointer: e.pointerId };
    setMenu(undefined);
    setNodeMenuId(undefined);
    setDesignOpen(false);
  };
  const beginWire = (e: ReactPointerEvent, node: WorkflowNode, port: WorkflowSocket) => {
    if (readonly || e.button !== 0) return;
    const point = pointAtPort(node, 'out', port.id);
    const next = { node, port, point };
    latestWire.current = next;
    setWire(next);
    capture(e, 'wire', point);
  };
  const move = (e: ReactPointerEvent) => {
    const active = canvasDrag.current;
    if (!active || active.pointer !== e.pointerId) return;
    const point = position(e.clientX, e.clientY);
    const dx = point.x - active.start.x;
    const dy = point.y - active.start.y;
    if (active.kind === 'pan') setView((prev) => ({ ...prev, x: active.origin.x + dx, y: active.origin.y + dy }));
    if (active.kind === 'node' && active.nodeId) {
      if (active.dragged || Math.hypot(dx, dy) > NODE_DRAG_THRESHOLD) {
        active.dragged = true;
        patchNode(active.nodeId, { x: clamp(active.origin.x + dx / view.zoom, -100000, 100000),
          y: clamp(active.origin.y + dy / view.zoom, -100000, 100000) });
      }
    }
    const current = latestWire.current;
    if (active.kind === 'wire' && current) {
      const target = targetUnderPointer(e);
      const snap = target && socketAvailable(current, target.node, target.port)
        ? pointAtPort(target.node, 'in', target.port.id) : undefined;
      const next = { ...current, point: world(point), snap };
      latestWire.current = next;
      setWire(next);
    }
  };
  const end = (e: ReactPointerEvent, canceled = false) => {
    const active = canvasDrag.current;
    if (active?.pointer !== e.pointerId) return;
    const current = latestWire.current;
    canvasDrag.current = null;
    latestWire.current = null;
    setWire(null);
    if (root.current?.hasPointerCapture(e.pointerId)) root.current.releasePointerCapture(e.pointerId);
    if (canceled) return;
    const point = position(e.clientX, e.clientY);
    if (active.kind === 'node' && active.nodeId && !active.dragged &&
      Math.hypot(point.x - active.start.x, point.y - active.start.y) <= NODE_DRAG_THRESHOLD) {
      showNode(active.nodeId);
    }
    if (!current) return;
    const target = targetUnderPointer(e);
    if (target) {
      if (socketAvailable(current, target.node, target.port)) attach(graph, current, target.node, target.port);
      return;
    }
    const element = document.elementFromPoint(e.clientX, e.clientY);
    if (element?.closest('[data-wf-background]')) openMenu(point, current);
  };
  const save = async () => {
    setSaving(true);
    try { await props.onSave(graph); setNotice({ text: '工作流已保存至本地库。' }); }
    catch (error) { setNotice({ text: String(error), error: true }); }
    finally { setSaving(false); }
  };
  const selectedNode = selection?.type === 'node' ? nodes.get(selection.id) : undefined;
  const selectedEdge = selection?.type === 'edge' ? graph.edges.find(edge => edge.id === selection.id) : undefined;
  const canInsertHuman = selectedEdge && WORKFLOW_NODES.human_input.inputs.some(port =>
    port.id === selectedEdge.sourcePort && port.id === selectedEdge.targetPort);
  const insertHuman = (edge: WorkflowEdge) => {
    const source = nodes.get(edge.source)!;
    const target = nodes.get(edge.target)!;
    const x = source.x + WIDTH + 70;
    const shift = Math.max(0, x + WIDTH + 70 - target.x);
    const human = makeWorkflowNode('human_input', newId(), x, (source.y + target.y) / 2);
    const next = {
      ...graph,
      nodes: [...graph.nodes.map(node => node.id !== source.id && node.x >= target.x
        ? { ...node, x: node.x + shift } : node), human],
      edges: graph.edges.flatMap(item => item === edge ? [
        { ...item, target: human.id }, { ...item, id: newId(), source: human.id },
      ] : [item]),
    };
    try { validateWorkflowGraph(next); }
    catch (error) { setNotice({ text: String(error), error: true }); return; }
    onChange(next);
    setSelection({ type: 'node', id: human.id });
    editNode(human.id);
  };
  const nodeState = selectedNode && run?.nodeStates?.[selectedNode.id];
  const cache = run?.status === 'ready_to_merge' ? run.workflowRuntime?.cache : undefined;
  const replayTargets = selectedNode && cache?.targets[selectedNode.id];
  const menuNode = !readonly && nodeMenuId ? nodes.get(nodeMenuId) : undefined;
  const editorNode = !readonly && editorNodeId ? nodes.get(editorNodeId) : undefined;
  const nodeMenuStyle = (node: WorkflowNode): CSSProperties => {
    const width = Math.min(270, size.width - 16);
    const left = node.x * view.zoom + view.x;
    const right = left + WIDTH * view.zoom + 8;
    const maxHeight = Math.min(445, size.height - 16);
    return { width, maxHeight,
      left: clamp(right + width <= size.width - 8 ? right : left - width - 8, 8, size.width - width - 8),
      top: clamp(node.y * view.zoom + view.y, 8, Math.max(8, size.height - maxHeight - 8)) };
  };
  const search = query.trim().toLowerCase();
  const sourcePort = menu?.source?.port;
  const acceptsWire = (node: WorkflowNode) =>
    !sourcePort || getNodeSockets(node).inputs.some((input) => portCompatible(sourcePort, input));
  const compatibleKinds = kindEntries.filter(([kind, def]) =>
    `${kind} ${def.label} ${def.category}`.toLowerCase().includes(search) && acceptsWire(makeWorkflowNode(kind, 'preview')));
  const builtinKinds = compatibleKinds.filter(([kind]) => kind !== 'custom_agent');
  const matchingLibrary = props.library.filter((node) => node.title.toLowerCase().includes(search) && acceptsWire(node));

  return (
    <div className="wf-canvas" data-workflow-canvas ref={root} tabIndex={0} aria-label="工作流节点画布"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          const pointer = canvasDrag.current?.pointer;
          if (pointer !== undefined && root.current?.hasPointerCapture(pointer)) root.current.releasePointerCapture(pointer);
          canvasDrag.current = null; latestWire.current = null; setWire(null);
          setMenu(undefined); setNodeMenuId(undefined); setDesignOpen(false); setEditorNodeId(undefined);
          return;
        }
        if (blockedBrowserInput(e.target)) return;
        if (e.code === 'Space') { space.current = true; e.preventDefault(); }
        if ((e.key === 'Delete' || e.key === 'Backspace') && selection) { e.preventDefault(); remove(selection.type, selection.id); }
      }}
      onPointerMove={move} onPointerUp={end} onPointerCancel={(e) => end(e, true)}
      onLostPointerCapture={(e) => { if (canvasDrag.current) end(e, true); }}
      onDragEnter={(e) => { if (!readonly && supportsFiles(e.dataTransfer.types)) {
        e.preventDefault(); dropDepth.current++; setDrop(true);
      } }}
      onDragOver={(e) => { if (supportsFiles(e.dataTransfer.types)) {
        e.preventDefault(); e.dataTransfer.dropEffect = readonly ? 'none' : 'copy';
      } }}
      onDragLeave={() => { if (--dropDepth.current <= 0) { dropDepth.current = 0; setDrop(false); } }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        if (readonly) return;
        dropDepth.current = 0; setDrop(false);
        const file = e.dataTransfer.files[0];
        if (!/\.json$/i.test(file.name) || file.size > MAX_WORKFLOW_SHARE_SIZE) {
          setNotice({ text: '请选择合规大小的 .trio.json 工作流文件。', error: true }); return;
        }
        const at = world(position(e.clientX, e.clientY));
        void file.text().then(async raw => {
          if (isDroppedNodePackage(file.name, raw)) {
            const result = await window.aiHub.importWorkflowNode({ raw });
            if (result.sharePreview) setNodeModal({ mode: 'import-node', raw, at });
            else if (result.node) importNode(result.node, result.warnings ?? [], at);
          } else {
            const result = await window.aiHub.importWorkflowPackage({ raw });
            if (result.sharePreview) setNodeModal({ mode: 'import-workflow', raw, at });
            else if (result.graph) props.onImport(result.graph, result.warnings ?? []);
          }
        })
          .catch((error) => setNotice({ text: String(error), error: true }));
      }}>
      <div className="wf-background" data-wf-background
        style={{ backgroundSize: `${23 * view.zoom}px ${23 * view.zoom}px`, backgroundPosition: `${view.x}px ${view.y}px` }}
        onPointerDown={(e) => {
          if (e.button === 0 || e.button === 1) { setSelection(undefined); capture(e, 'pan', view); }
        }}
        onContextMenu={(e) => { e.preventDefault(); openMenu(position(e.clientX, e.clientY)); }}
        onDoubleClick={(e) => openMenu(position(e.clientX, e.clientY))} />

      <div className="wf-world" style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.zoom})` }}>
        <svg className="wf-wires" width="1" height="1" aria-label="工作流连线">
          {graph.edges.map((edge) => {
            const from = nodes.get(edge.source);
            const to = nodes.get(edge.target);
            if (!from || !to) return null;
            const a = pointAtPort(from, 'out', edge.sourcePort);
            const b = pointAtPort(to, 'in', edge.targetPort);
            const color = WORKFLOW_PORTS[getNodeSockets(from).outputs.find((p) => p.id === edge.sourcePort)?.type ?? 'task'].color;
            const selected = selection?.type === 'edge' && selection.id === edge.id;
            const running = run?.activeNodeIds?.includes(to.id);
            const d = wirePath(a, b);
            return <g key={edge.id} style={{ '--wire': color } as CSSProperties}>
              <path className={`wf-wire ${selected ? 'is-selected' : ''}`} data-workflow-edge d={d} />
              {running && <path className="wf-wire-pulse" d={d} />}
              {!readonly && <path className="wf-wire-hit" d={d}
                onPointerDown={(e) => { e.stopPropagation(); root.current?.focus(); setSelection({ type: 'edge', id: edge.id }); }}
                onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); remove('edge', edge.id); }} />}
              {selected && !readonly && <g className="wf-wire-remove" role="button" aria-label="断开连线"
                transform={`translate(${(a.x + b.x) / 2} ${(a.y + b.y) / 2})`} onClick={() => remove('edge', edge.id)}>
                <circle r={11} /><path d="M-3.5 -3.5 3.5 3.5 M3.5 -3.5 -3.5 3.5" />
              </g>}
            </g>;
          })}
          {wire && <path className="wf-wire is-draft" style={{ '--wire': WORKFLOW_PORTS[wire.port.type].color } as CSSProperties}
            d={wirePath(pointAtPort(wire.node, 'out', wire.port.id), wire.snap ?? wire.point)} />}
        </svg>
        {graph.nodes.map((node) => {
          const spec = getNodeSockets(node);
          const current = run?.nodeStates?.[node.id];
          const active = run?.activeNodeIds?.includes(node.id);
          const selected = selectedNode?.id === node.id;
          const sop = run?.sopExecution?.nodeId === node.id && !run.followUps?.length ? run.sopExecution : undefined;
          const summary = sop ? `${sop.modelName} · SOP v${sop.version}` : nodeConfigurationSummary(node, models);
          const reused = run?.workflowRuntime?.replay?.reused.includes(node.id);
          return (
            <article className={`wf-node ${selected ? 'is-selected' : ''} ${active ? 'is-running' : ''} ${node.bypassed ? 'is-bypassed' : ''} ${current?.status === 'waiting' ? 'is-waiting' : ''}`}
              key={node.id} data-workflow-node={node.kind} style={{ left: node.x, top: node.y, width: WIDTH, '--tone': tone(node) } as CSSProperties}
              tabIndex={0} aria-label={node.title}
              onClick={(e) => { if ((readonly || e.detail === 0) && !blockedBrowserInput(e.target)) showNode(node.id); }}
              onKeyDown={(e) => { if (e.key === 'Enter' && e.target === e.currentTarget) showNode(node.id); }}
              onPointerDown={(e) => {
                if (blockedBrowserInput(e.target)) return;
                if (e.button === 1 || (space.current && e.button === 0)) { capture(e, 'pan', view); return; }
                if (e.button !== 0 || readonly) return;
                setSelection({ type: 'node', id: node.id });
                capture(e, 'node', node, node.id);
              }}>
              <header className="wf-node-header">
                {active ? <LoaderCircle className="wf-spin" size={15} /> : <span className="wf-node-mark">
                  {node.kind === 'human_input' ? <UserRound size={15} /> : <GitFork size={13} />}</span>}
                <span className="wf-node-title" title={node.title}>{reused && '已复用 · '}{sop ? 'SOP 执行' : node.title}</span>
                {node.bypassed && <Zap size={13} className="text-amber-300" aria-label="已旁路" />}
              </header>
              <div className="wf-node-ports">
                {(['in', 'out'] as const).map((side) => <div className={`wf-ports-${side}`} key={side}>
                  {(side === 'in' ? spec.inputs : spec.outputs).map((port) => (
                    <div className="wf-port-row" key={port.id} style={{ '--port': WORKFLOW_PORTS[port.type].color } as CSSProperties}>
                      <button className={`wf-socket ${side === 'in' && wire && socketAvailable(wire, node, port) ? 'compatible' : ''}`}
                        title={`${side === 'in' ? '输入' : '输出'} · ${WORKFLOW_PORTS[port.type].label}`}
                        aria-label={`${node.title} ${side === 'in' ? '输入' : '输出'} ${WORKFLOW_PORTS[port.type].label}`}
                        data-node-id={node.id} data-wf-input={side === 'in' ? port.id : undefined}
                        onPointerDown={side === 'out' ? (e) => beginWire(e, node, port) : undefined} />
                      <span>{WORKFLOW_PORTS[port.type].label}{side === 'in' && port.multi ? ' +' : ''}</span>
                    </div>
                  ))}
                </div>)}
              </div>
              {node.config.subtitle && <div className="wf-node-subtitle truncate" title={node.config.subtitle}>{node.config.subtitle}</div>}
              <div className="wf-node-summary" title={summary}>{summary}</div>
              {nodeAccessLabel(node.config) && <div className="wf-node-access-summary">{nodeAccessLabel(node.config)}</div>}
              {(current || node.bypassed || executionKind(node) === 'tool_agent') && <footer className={`wf-node-footer ${current?.status ?? ''}`}>
                <span>{statusText(node, current)}</span>
                {current?.summary && <span className="wf-node-preview" title={current.summary}>{current.summary}</span>}
              </footer>}
            </article>
          );
        })}
      </div>

      <div className="wf-toolbar">
        <div className="wf-toolbar-group">
          <button className="wf-back" data-canvas-back title="返回对话视图" onClick={() => props.onView('dialogue')}><ArrowLeft size={16} />返回</button>
          {readonly ? <strong className="wf-run-name">{graph.name}</strong> : <>
            <input aria-label="工作流名称" placeholder="工作流名称" value={graph.name}
              onChange={(e) => onChange({ ...graph, name: e.target.value })} />
            <button title="保存工作流" onClick={() => void save()} disabled={saving || !graph.name.trim()}>
              {saving ? <LoaderCircle size={15} className="wf-spin" /> : <Save size={15} />}<span>保存工作流</span></button>
          </>}
        </div>
        <div className="wf-toolbar-group">
          {!readonly && <>
            <div className="wf-design-control">
              <button type="button" data-canvas-design-trigger aria-expanded={designOpen} onClick={() => {
                setNodeMenuId(undefined);
                setMenu(undefined);
                setDesignOpen(!designOpen);
              }}><SlidersHorizontal size={15} />设计 <ChevronDown size={13} /></button>
              {designOpen && <div className="wf-design-menu" data-canvas-design-menu aria-label="设计操作">
                {canInsertHuman && <button type="button" className="wf-menu-row" data-insert-human
                  onClick={() => insertHuman(selectedEdge)}><UserRound size={15} />在连线上插入人类节点</button>}
                <button type="button" className="wf-menu-row" data-design-add-node
                  onClick={() => openMenu({ x: Math.min(size.width - 20, size.width * 0.6), y: 80 })}><Plus size={15} />添加节点...</button>
                <button type="button" className="wf-menu-row" data-design-add-custom-node onClick={() => editNode(addNode('custom_agent').id)}>新建自定义智能体节点</button>
                <button type="button" className="wf-menu-row" data-design-import-node onClick={() => { setDesignOpen(false); setNodeModal('import-node'); }}>导入单个节点...</button>
                <button type="button" className="wf-menu-row" data-design-edit-node disabled={!selectedNode}
                  onClick={() => selectedNode && editNode(selectedNode.id)}><SlidersHorizontal size={15} />编辑选中节点参数...</button>
                <button type="button" className="wf-menu-row" onClick={() => {
                  onChange(autoLayoutWorkflowGraph(graph)); setDesignOpen(false);
                }}><LayoutGrid size={15} />自动排版布局</button>
                <button type="button" className="wf-menu-row" onClick={() => {
                  fit(); setDesignOpen(false);
                }}><Focus size={15} />适配画布视野</button>
                <div className="wf-switch-divider">
                  <button type="button" className="wf-menu-row" disabled={!selectedNode}
                    onClick={() => selectedNode && duplicateNode(selectedNode)}><Copy size={15} />复制选中节点</button>
                  <button type="button" className="wf-menu-row" data-design-delete-selection disabled={!selection}
                    onClick={() => selection && remove(selection.type, selection.id)}><Trash2 size={15} />删除选中项</button>
                  <button type="button" className="wf-menu-row" onClick={resetGraph}><RotateCcw size={15} />重置为默认模板</button>
                </div>
              </div>}
            </div>
            <button title="导入工作流" onClick={props.onOpenImport}><FileUp size={15} /><span>导入工作流</span></button>
          </>}
          {run && canLearnWorkflowSop(run) && <button data-capture-sop title="提炼为 SOP"
              onClick={props.onCaptureSop}><Zap size={15} /><span>提炼为 SOP</span></button>}
          <button className="wf-primary" title="一键导出分享" disabled={!graph.name.trim()}
            onClick={props.onOpenShare}><Share2 size={15} /><span>一键导出分享</span></button>
          <button data-canvas-toggle-split onClick={() => props.onView(props.full ? 'split' : 'canvas')}>
            <PanelsTopLeft size={15} />{props.full ? '分屏对照' : '全屏画布'}</button>
        </div>
      </div>

      <div className="wf-hud">
        <div className="wf-hud-buttons">
          <button title="缩小" onClick={() => zoomAt(view.zoom / 1.18, { x: size.width / 2, y: size.height / 2 })}><Minus size={14} /></button>
          <button title="重置为 100%" onClick={() => zoomAt(1, { x: size.width / 2, y: size.height / 2 })}>{Math.round(view.zoom * 100)}%</button>
          <button title="放大" onClick={() => zoomAt(view.zoom * 1.18, { x: size.width / 2, y: size.height / 2 })}><Plus size={14} /></button>
          <button title="适配画布" onClick={fit}><Focus size={15} /></button>
          {!readonly && <button title="自动排版" onClick={() => onChange(autoLayoutWorkflowGraph(graph))}><LayoutGrid size={14} /></button>}
        </div>
        <svg className="wf-minimap" role="img" aria-label="工作流小地图" width="160" height="78"
          viewBox={`${bounds.x} ${bounds.y} ${bounds.width} ${bounds.height}`}
          onPointerDown={(e) => {
            const matrix = e.currentTarget.getScreenCTM()?.inverse();
            if (!matrix) return;
            const target = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix);
            setView({ ...view, x: size.width / 2 - target.x * view.zoom, y: size.height / 2 - target.y * view.zoom });
          }}>
          {graph.nodes.map((node) => <rect key={node.id} x={node.x} y={node.y} width={WIDTH}
            height={compactNodeHeight(node, Boolean(run?.nodeStates?.[node.id] || node.bypassed || executionKind(node) === 'tool_agent'))}
            rx={16} fill={tone(node)} opacity={0.63} />)}
          <rect x={-view.x / view.zoom} y={-view.y / view.zoom} width={size.width / view.zoom}
            height={size.height / view.zoom} stroke="#e0dfff" strokeWidth="1" vectorEffect="non-scaling-stroke" fill="#c4b5fd14" />
        </svg>
      </div>

      {!run && props.full && <form className="wf-launch" onSubmit={(e) => { e.preventDefault(); props.onLaunch(); }}>
        <button type="button" title="选择 Git 仓库" onClick={props.onPickRepo}><FolderOpen size={17} />
          <span>{props.repoPath.split(/[\\/]/).filter(Boolean).at(-1) || '选择仓库'}</span></button>
        <input aria-label="任务指令" placeholder="描述要执行的任务…" value={props.instruction} onChange={(e) => props.onInstruction(e.target.value)} />
        <button type="submit" className="wf-primary" disabled={props.launching || !props.instruction.trim()}>
          {props.launching ? <LoaderCircle size={16} className="wf-spin" /> : <Zap size={16} />} 按当前画布启动运行
        </button>
      </form>}
      {run && props.full && <div className="wf-launch wf-monitor">
        {run.status === 'waiting_human_input' && <button className="wf-primary" onClick={() => props.onView('split')}>
          <UserRound size={15} />处理人类节点</button>}
        {run.status === 'waiting_plan_approval' && <>
          <button className="wf-primary" onClick={() => props.onApprove()}>确认方案并继续</button>
          <button onClick={() => props.onApprove(true)}>重新规划</button>
        </>}
        {run.workflowRuntime?.waiting?.kind === 'acceptance' &&
          <button className="wf-primary" onClick={() => props.onView('split')}>查看验收依据并确认</button>}
        {run.status === 'waiting_human_arbitration' && run.workflowRuntime?.waiting?.kind !== 'acceptance' && <>
          <button className="wf-primary" onClick={() => props.onArbitrate(true)}>重试整改</button>
          <button onClick={() => props.onArbitrate(false)}>人工放行</button>
        </>}
        <button title={run.statusMessage} onClick={() => props.onView('split')}>查看会话与消息队列</button>
      </div>}
      {notice && <div className={`wf-notice ${notice.error ? 'wf-error' : ''}`} role={notice.error ? 'alert' : 'status'}>
        {notice.text}<button title="关闭提示" onClick={() => setNotice(undefined)}><X size={14} /></button>
      </div>}
      {selectedNode && run && <aside className="wf-details">
        <header><strong>{selectedNode.title}</strong><button title="关闭节点详情" onClick={() => setSelection(undefined)}><X size={15} /></button></header>
        <p>{statusText(selectedNode, nodeState) || '会话阶段快照'}</p>
        {nodeAccessLabel(selectedNode.config) && <p>{nodeAccessLabel(selectedNode.config)}</p>}
        {run.workflowRuntime?.replay?.reused.includes(selectedNode.id) && <p>本次复用已保存的节点结果，未重新调用。</p>}
        {cache && replayTargets && <div className="mb-3 space-y-2" data-replay-preview>
          <p>在 {cache.sha.slice(0, 8)} 上增量执行，保留已有改动。复用 {Object.keys(cache.outputs).length - replayTargets.length} 个节点，重新验收后手动合并。</p>
          <details><summary className="cursor-pointer">将重跑 {replayTargets.length} 个节点</summary>
            <p>{graph.nodes.filter(item => replayTargets.includes(item.id)).map(item => item.title).join('、')}</p>
          </details>
          <button type="button" className="wf-primary" data-rerun-node disabled={rerunning} onClick={async () => {
            setRerunning(true);
            try { await props.onRerunNode(selectedNode.id); }
            catch (error) { setNotice({ text: String(error), error: true }); }
            finally { setRerunning(false); }
          }}>{rerunning ? '检查缓存中…' : '从此节点重跑'}</button>
        </div>}
        {nodeState && <>
          {!!nodeState.calls && <p>调用 {nodeState.calls} 次{nodeState.totalTokens ? ` · ${nodeState.totalTokens} tokens` : ''}</p>}
          {!!nodeState.routeAttempts?.length && <p>最近使用 · {nodeState.routeAttempts.join(' → ')}</p>}
          <pre>{nodeState.summary || '暂无输出'}</pre></>}
      </aside>}
      {menuNode && <WorkflowNodeSwitch node={menuNode} models={models} style={nodeMenuStyle(menuNode)}
        onChange={(patch) => patchNodeConfig(menuNode, patch)}
        onToggleBypass={() => patchNode(menuNode.id, { bypassed: !menuNode.bypassed })}
        onEdit={() => editNode(menuNode.id)} onClose={() => setNodeMenuId(undefined)} />}
      {editorNode && <aside className="wf-editor-drawer" aria-label="节点参数编辑">
        <header>
          <div className="min-w-0"><strong>节点参数</strong><p className="truncate">{editorNode.title || WORKFLOW_NODES[editorNode.kind].label}</p></div>
          <button type="button" title="关闭节点参数" data-close-node-editor onClick={() => setEditorNodeId(undefined)}><X size={17} /></button>
        </header>
        <div className="wf-editor-scroll">
          <NodeParameters node={editorNode} models={models} repoPath={props.repoPath} rename={(title) => patchNode(editorNode.id, { title })}
            change={(patch) => patchNodeConfig(editorNode, patch)} />
        </div>
        <footer>
          <button data-save-custom-node disabled={savingNode} onClick={() => void updateLibrary(editorNode)}>存入我的节点库</button>
          <button data-share-single-node onClick={() => setNodeModal(editorNode)}>分享此节点</button>
          <button type="button" title="复制节点" onClick={() => duplicateNode(editorNode)}><Copy size={14} />复制节点</button>
          <button type="button" title="删除节点" onClick={() => remove('node', editorNode.id)}><Trash2 size={14} />删除节点</button>
        </footer>
      </aside>}
      {menu && <aside className="wf-palette" role="dialog" aria-label="添加节点"
        style={{ left: clamp(menu.at.x, 8, Math.max(8, size.width - 263)), top: clamp(menu.at.y, 55, Math.max(55, size.height - 370)) }}
        onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => {
          if (e.key === 'Escape') { setMenu(undefined); root.current?.focus(); }
          if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
            if (compatibleKinds[0]?.[0] === 'custom_agent') addNode('custom_agent');
            else if (matchingLibrary[0]) addNode(matchingLibrary[0].kind, matchingLibrary[0]);
            else if (builtinKinds[0]) addNode(builtinKinds[0][0]);
          }
        }}>
        <label><Search size={15} /><input autoFocus aria-label="搜索节点" placeholder="搜索节点…" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
        <div className="wf-palette-list">
          {compatibleKinds.some(([kind]) => kind === 'custom_agent') &&
            <button onClick={() => addNode('custom_agent')}>+ 自定义智能体节点</button>}
          <button data-palette-import-node onClick={() => setNodeModal('import-node')}>导入单个节点...</button>
          {matchingLibrary.length > 0 && <h3>我的自定义节点</h3>}
          {matchingLibrary.map((n) =>
            <div className="wf-library-item" key={n.id}><button onClick={() => addNode(n.kind, n)}>{n.title}</button>
              <button title="从节点库删除" disabled={savingNode} onClick={() => void updateLibrary(n, true)}><Trash2 size={13} /></button></div>)}
          {builtinKinds.map(([kind, def], index) => <div key={kind}>
            {(index === 0 || builtinKinds[index - 1][1].category !== def.category) && <h3>{def.category}</h3>}
            <button onClick={() => addNode(kind)}><span style={{ background: WORKFLOW_PORTS[def.color].color }} /> {def.label}
              {menu.source && <Check size={13} />}</button>
          </div>)}
          {!compatibleKinds.length && !matchingLibrary.length && <p>没有匹配的节点</p>}
        </div>
      </aside>}
      {nodeModal === 'import-node' ? <WorkflowShareModal mode="import-node" repoPath={props.repoPath}
        onImportNode={importNode} onClose={() => setNodeModal(undefined)} />
        : nodeModal && 'mode' in nodeModal ? nodeModal.mode === 'import-node'
          ? <WorkflowShareModal mode="import-node" repoPath={props.repoPath} initialRaw={nodeModal.raw}
            onImportNode={(node, warnings) => importNode(node, warnings, nodeModal.at)}
            onClose={() => setNodeModal(undefined)} />
          : <WorkflowShareModal mode="import" graph={graph} repoPath={props.repoPath} initialRaw={nodeModal.raw}
            onImport={props.onImport} onClose={() => setNodeModal(undefined)} />
        : nodeModal && <WorkflowShareModal mode="share-node" node={nodeModal} repoPath={props.repoPath}
          onClose={() => setNodeModal(undefined)} />}
      {drop && <div className="wf-drop"><FileUp size={30} /><strong>松开导入节点或工作流</strong></div>}
    </div>
  );
}
