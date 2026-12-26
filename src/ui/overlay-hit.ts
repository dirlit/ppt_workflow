/**
 * Pure TypeScript (zero-DOM) overlay hit-testing, hierarchy union-bbox aggregation,
 * two-level drill-down, Alt+Click layer penetration, marquee intersection, and Hold-to-Peek state.
 */

import { DEFAULT_CANVAS_16_9 } from '../types/ir.ts';
import type { BBox, BBoxEntry, BlockIR, CanvasSize, SlideIR } from '../types/ir.ts';

export interface PointPx { readonly x: number; readonly y: number; }
export interface BreadcrumbItem { readonly blockId: string; readonly kind: BlockIR['kind']; readonly label: string; readonly locked: boolean; }
export interface PeekFrame { readonly slideId: string; readonly html: string; readonly bboxes?: readonly BBoxEntry[]; readonly snapshotId?: string; }

export interface OverlayNode {
  readonly blockId: string;
  readonly parentBlockId: string | null;
  readonly ancestorIds: readonly string[];
  readonly depth: number;
  readonly kind: BlockIR['kind'];
  readonly locked: boolean;
  readonly partRole?: string;
  readonly bbox: BBox;
  readonly ownBBox: BBox;
  readonly hasChildren: boolean;
  readonly zIndex: number;
}

export interface SelectionState {
  readonly selectedBlockIds: readonly string[];
  readonly activeBlockId: string | null;
  readonly drillParentId: string | null;
  readonly breadcrumbs: readonly BreadcrumbItem[];
}

export interface HoldToPeekInput {
  readonly isPeeking: boolean;
  readonly currentFrame: PeekFrame;
  readonly previousFrame: PeekFrame | null;
  readonly changedBlockIds: readonly string[];
  readonly nodes: readonly OverlayNode[];
}

export interface PeekViewResult {
  readonly isPeeking: boolean;
  readonly activeFrame: PeekFrame;
  readonly changedBlockIds: readonly string[];
  readonly changedNodes: readonly OverlayNode[];
}

export function createEmptySelection(): SelectionState {
  return { selectedBlockIds: [], activeBlockId: null, drillParentId: null, breadcrumbs: [] };
}

export function computeUnionBBox(boxes: readonly BBox[]): BBox | null {
  if (boxes.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY, minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY, maxY = Number.NEGATIVE_INFINITY;
  for (const b of boxes) {
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.w > maxX) maxX = b.x + b.w;
    if (b.y + b.h > maxY) maxY = b.y + b.h;
  }
  return { x: minX, y: minY, w: Math.max(0, maxX - minX), h: Math.max(0, maxY - minY) };
}

export function normalizeRect(start: PointPx, end: PointPx): BBox {
  return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), w: Math.abs(end.x - start.x), h: Math.abs(end.y - start.y) };
}

export function pointInBBox(point: PointPx, box: BBox): boolean {
  return point.x >= box.x && point.x <= box.x + box.w && point.y >= box.y && point.y <= box.y + box.h;
}

export function bboxesIntersect(a: BBox, b: BBox): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function buildMeasuredMap(entries: readonly BBoxEntry[] | undefined, canvas: CanvasSize): ReadonlyMap<string, BBox> {
  const map = new Map<string, BBox>();
  if (!entries) return map;
  for (const entry of entries) {
    if (!entry.blockId) continue;
    const pxBox: BBox = {
      x: entry.norm.x * canvas.widthPx, y: entry.norm.y * canvas.heightPx,
      w: entry.norm.w * canvas.widthPx, h: entry.norm.h * canvas.heightPx,
    };
    const prev = map.get(entry.blockId);
    map.set(entry.blockId, prev ? (computeUnionBBox([prev, pxBox]) ?? pxBox) : pxBox);
  }
  return map;
}

/** Flattens SlideIR blocks into OverlayNodes with parent Union BBox aggregated across descendants. */
export function buildOverlayNodes(
  blocks: readonly BlockIR[],
  measuredEntries?: readonly BBoxEntry[],
  canvas: CanvasSize = DEFAULT_CANVAS_16_9,
): readonly OverlayNode[] {
  const measured = buildMeasuredMap(measuredEntries, canvas);
  const out: OverlayNode[] = [];
  let zCursor = 0;

  function visit(block: BlockIR, parentBlockId: string | null, ancestorIds: readonly string[]): BBox {
    const zIndex = zCursor++;
    const ownBBox = measured.get(block.blockId) ?? block.bbox;
    const kids = block.children ?? [];
    const nodeIndex = out.length;
    const base: OverlayNode = {
      blockId: block.blockId, parentBlockId, ancestorIds, depth: ancestorIds.length,
      kind: block.kind, locked: block.locked,
      ...(block.partRole !== undefined ? { partRole: block.partRole } : {}),
      bbox: ownBBox, ownBBox, hasChildren: kids.length > 0, zIndex,
    };
    out.push(base);
    if (kids.length === 0) return ownBBox;

    const childBoxes: BBox[] = [ownBBox];
    const nextAncestors = [...ancestorIds, block.blockId];
    for (const child of kids) childBoxes.push(visit(child, block.blockId, nextAncestors));
    const unionBox = computeUnionBBox(childBoxes) ?? ownBBox;
    out[nodeIndex] = { ...base, bbox: unionBox };
    return unionBox;
  }

  for (const block of blocks) visit(block, null, []);
  return out;
}

export function buildBreadcrumbs(nodes: readonly OverlayNode[], blockId: string | null): readonly BreadcrumbItem[] {
  if (!blockId) return [];
  const byId = new Map(nodes.map((n) => [n.blockId, n]));
  const target = byId.get(blockId);
  if (!target) return [];
  return [...target.ancestorIds, target.blockId]
    .map((id) => byId.get(id))
    .filter((n): n is OverlayNode => n !== undefined)
    .map((n) => ({
      blockId: n.blockId, kind: n.kind, locked: n.locked,
      label: n.partRole ? `${n.partRole} (${n.blockId})` : `${n.kind} (${n.blockId})`,
    }));
}

function topMostHit(candidates: readonly OverlayNode[], point: PointPx): OverlayNode | null {
  let best: OverlayNode | null = null;
  for (const node of candidates) {
    if (pointInBBox(point, node.bbox) && (!best || node.zIndex > best.zIndex)) best = node;
  }
  return best;
}

function singleSelection(nodes: readonly OverlayNode[], node: OverlayNode, drillParentId: string | null): SelectionState {
  return { selectedBlockIds: [node.blockId], activeBlockId: node.blockId, drillParentId, breadcrumbs: buildBreadcrumbs(nodes, node.blockId) };
}

/** Single click: selects topmost top-level semantic block (or direct child inside current drill scope). */
export function selectOnClick(
  nodes: readonly OverlayNode[],
  point: PointPx,
  current: SelectionState = createEmptySelection(),
): SelectionState {
  if (current.drillParentId !== null) {
    const hitChild = topMostHit(nodes.filter((n) => n.parentBlockId === current.drillParentId), point);
    if (hitChild) return singleSelection(nodes, hitChild, current.drillParentId);
  }
  const hitTop = topMostHit(nodes.filter((n) => n.depth === 0), point);
  return hitTop ? singleSelection(nodes, hitTop, null) : createEmptySelection();
}

/** Double click: drills down from parent container into direct child at point and updates breadcrumbs. */
export function selectOnDoubleClick(
  nodes: readonly OverlayNode[],
  point: PointPx,
  current: SelectionState = createEmptySelection(),
): SelectionState {
  const byId = new Map(nodes.map((n) => [n.blockId, n]));
  const active = current.activeBlockId ? byId.get(current.activeBlockId) ?? null : null;
  let container: OverlayNode | null = null;

  if (active && active.hasChildren && pointInBBox(point, active.bbox)) {
    container = active;
  } else {
    const scope = current.drillParentId !== null
      ? nodes.filter((n) => n.parentBlockId === current.drillParentId)
      : nodes.filter((n) => n.depth === 0);
    const hit = topMostHit(scope, point) ?? topMostHit(nodes.filter((n) => n.depth === 0), point);
    if (!hit) return createEmptySelection();
    if (!hit.hasChildren) return singleSelection(nodes, hit, hit.parentBlockId);
    container = hit;
  }

  const hitChild = topMostHit(nodes.filter((n) => n.parentBlockId === container.blockId), point);
  return hitChild
    ? singleSelection(nodes, hitChild, container.blockId)
    : singleSelection(nodes, container, container.parentBlockId);
}

/** Alt+Click: penetrates overlapping layers at point, cycling topmost -> bottommost -> wrap. */
export function selectOnAltClick(
  nodes: readonly OverlayNode[],
  point: PointPx,
  current: SelectionState = createEmptySelection(),
): SelectionState {
  const allHits = nodes.filter((n) => pointInBBox(point, n.bbox)).sort((a, b) => b.zIndex - a.zIndex);
  if (allHits.length === 0) return createEmptySelection();
  const sameScope = allHits.filter((n) => n.parentBlockId === current.drillParentId);
  const stack = sameScope.length > 1 ? sameScope : allHits;
  const idx = current.activeBlockId ? stack.findIndex((n) => n.blockId === current.activeBlockId) : -1;
  const nextNode = stack[(idx + 1) % stack.length];
  return singleSelection(nodes, nextNode, nextNode.parentBlockId);
}

/** Free marquee rectangle selection intersecting elements within current scope (default top-level). */
export function selectByMarquee(
  nodes: readonly OverlayNode[],
  start: PointPx,
  end: PointPx,
  current: SelectionState = createEmptySelection(),
): SelectionState {
  const rect = normalizeRect(start, end);
  const scope = nodes.filter((n) => n.parentBlockId === current.drillParentId);
  const zeroArea = rect.w === 0 && rect.h === 0;
  const matched = scope
    .filter((n) => (zeroArea ? pointInBBox(start, n.bbox) : bboxesIntersect(rect, n.bbox)))
    .sort((a, b) => a.zIndex - b.zIndex);
  if (matched.length === 0) return createEmptySelection();
  const primary = matched[matched.length - 1];
  return {
    selectedBlockIds: matched.map((n) => n.blockId),
    activeBlockId: primary.blockId,
    drillParentId: current.drillParentId,
    breadcrumbs: buildBreadcrumbs(nodes, primary.blockId),
  };
}

function flattenToMap(blocks: readonly BlockIR[] | undefined, map: Map<string, string>): void {
  if (!blocks) return;
  for (const block of blocks) {
    const { children, ...ownFields } = block;
    map.set(block.blockId, JSON.stringify(ownFields));
    if (children && children.length > 0) flattenToMap(children, map);
  }
}

/** Computes sorted list of blockIds added, removed, or modified between two versions of a slide. */
export function computeChangedBlockIds(beforeSlide: SlideIR | undefined, afterSlide: SlideIR | undefined): readonly string[] {
  const beforeMap = new Map<string, string>();
  const afterMap = new Map<string, string>();
  flattenToMap(beforeSlide?.blocks, beforeMap);
  flattenToMap(afterSlide?.blocks, afterMap);
  const changed = new Set<string>();
  for (const [id, sig] of afterMap) { if (beforeMap.get(id) !== sig) changed.add(id); }
  for (const id of beforeMap.keys()) { if (!afterMap.has(id)) changed.add(id); }
  return [...changed].sort();
}

/** Hold-to-Peek pure state resolver: swaps to previous frame and returns changed overlay nodes. */
export function resolveHoldToPeek(input: HoldToPeekInput): PeekViewResult {
  const canPeek = input.isPeeking && input.previousFrame !== null;
  const changedSet = new Set(input.changedBlockIds);
  return {
    isPeeking: canPeek,
    activeFrame: canPeek && input.previousFrame ? input.previousFrame : input.currentFrame,
    changedBlockIds: [...changedSet].sort(),
    changedNodes: input.nodes.filter((n) => changedSet.has(n.blockId)),
  };
}
