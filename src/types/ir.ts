/**
 * Core IR, Patch, Lint, Template, Render, and Workspace type contracts (M1 + M2).
 * Shared single source of truth across core, sidecar, ooxml, UI, and tests.
 */

export const IR_SCHEMA_VERSION = '1.0' as const;
export const PPTWF_DESCR_PREFIX = 'pptwf:' as const;

export interface CanvasSize { readonly widthPx: number; readonly heightPx: number; }
export const DEFAULT_CANVAS_16_9: CanvasSize = { widthPx: 1280, heightPx: 720 };

/** Axis-aligned bounding box (canvas px on BlockIR; 0..1 or EMU on BBoxEntry). */
export interface BBox { readonly x: number; readonly y: number; readonly w: number; readonly h: number; }

export interface SourceRef { readonly uri: string; readonly label?: string; readonly page?: number; }

export type BlockKind = 'text' | 'shape' | 'table' | 'card' | 'chart' | 'math' | 'svg';
export type TextAlign = 'left' | 'center' | 'right';
export type ShapePreset = 'rect' | 'roundRect' | 'ellipse' | 'line';
export type ChartKind = 'bar' | 'line' | 'pie' | 'scatter';
export type ChartMorphMode = 'native_progressive' | 'static_vector_morph';
export type TargetHost = 'ppt365' | 'wps' | 'generic';
export type MorphEnterMode = 'none' | 'ghost';

export interface TextContent {
  readonly value: string;
  readonly fontFamily: string;
  readonly fontSizePt: number;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly colorHex?: string;
  readonly align?: TextAlign;
  readonly lineHeight?: number;
  readonly paddingPx?: number;
  /** Optional explicit font file path (.ttf/.ttc/.otf) for deterministic metrics & lint. */
  readonly fontPath?: string;
}

export interface ShapeContent {
  readonly preset: ShapePreset;
  readonly fillHex?: string;
  readonly strokeHex?: string;
  readonly strokeWidthPx?: number;
  readonly cornerRadiusPx?: number;
}

export interface TableContent {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly fontFamily?: string;
  readonly fontSizePt?: number;
  readonly fontPath?: string;
}

export interface ChartSeries {
  readonly name: string;
  readonly values: readonly number[];
  readonly colorHex?: string;
}

export interface ChartContent {
  readonly chartKind: ChartKind;
  readonly title?: string;
  readonly categories: readonly string[];
  readonly series: readonly ChartSeries[];
  readonly showLegend?: boolean;
  readonly showDataLabels?: boolean;
  readonly xAxisTitle?: string;
  readonly yAxisTitle?: string;
  /** Default: 'native_progressive' (keeps native editable OOXML chart + xlsx). */
  readonly morphMode?: ChartMorphMode;
}

export interface MathContent {
  readonly latex: string;
  readonly displayMode?: boolean;
  readonly fontSizePt?: number;
  readonly colorHex?: string;
}

export interface SvgContent {
  readonly svgXml: string;
  readonly altText?: string;
}

export interface BlockIR {
  readonly blockId: string;
  readonly kind: BlockKind;
  readonly bbox: BBox;
  readonly locked: boolean;
  readonly morphId?: string;
  readonly partRole?: string;
  readonly morphEnter?: MorphEnterMode;
  readonly sourceRef?: SourceRef;
  readonly text?: TextContent;
  readonly shape?: ShapeContent;
  readonly table?: TableContent;
  readonly chart?: ChartContent;
  readonly math?: MathContent;
  readonly svg?: SvgContent;
  readonly children?: readonly BlockIR[];
}

export interface SlideIR {
  readonly slideId: string;
  readonly title?: string;
  readonly layoutName?: string;
  readonly backgroundHex?: string;
  readonly speakerNotes?: string;
  readonly morphDurationMs?: number;
  readonly targetHost?: TargetHost;
  readonly blocks: readonly BlockIR[];
}

export interface DeckIR {
  readonly schemaVersion: typeof IR_SCHEMA_VERSION;
  readonly deckId: string;
  readonly title: string;
  readonly canvas: CanvasSize;
  readonly templatePath?: string;
  readonly slides: readonly SlideIR[];
}

// --- Atomic Patch Operations & Lock Guard ---

export type LockResolution = 'shrink_target' | 'unlock_temp' | 'cancel';
export type LockViolationReason =
  | 'direct_edit'
  | 'ancestor_locked'
  | 'descendant_locked'
  | 'layout_collision'
  | 'slide_delete_locked';

export interface LockConflict {
  readonly code: 'LOCK_VIOLATION';
  readonly slideId: string;
  readonly lockedBlockId: string;
  readonly offendingBlockId?: string;
  readonly reason: LockViolationReason;
  readonly message: string;
  readonly resolutions: readonly LockResolution[];
}

export interface BlockPatchChanges {
  readonly bbox?: BBox;
  readonly morphId?: string | null;
  readonly partRole?: string | null;
  readonly morphEnter?: MorphEnterMode | null;
  readonly sourceRef?: SourceRef | null;
  readonly text?: TextContent;
  readonly shape?: ShapeContent;
  readonly table?: TableContent;
  readonly chart?: Partial<ChartContent>;
  readonly math?: Partial<MathContent>;
  readonly svg?: Partial<SvgContent>;
}

export interface SlidePatchChanges {
  readonly title?: string | null;
  readonly layoutName?: string | null;
  readonly backgroundHex?: string | null;
  readonly speakerNotes?: string | null;
  readonly morphDurationMs?: number | null;
  readonly targetHost?: TargetHost | null;
}

export interface SlideAddOp { readonly op: 'slide_add'; readonly slide: SlideIR; readonly index?: number; }
export interface SlideDeleteOp { readonly op: 'slide_delete'; readonly slideId: string; }
export interface SlidePatchOp { readonly op: 'slide_patch'; readonly slideId: string; readonly patch: SlidePatchChanges; }
export interface BlockAddOp { readonly op: 'block_add'; readonly slideId: string; readonly parentBlockId?: string; readonly block: BlockIR; }
export interface BlockModifyOp { readonly op: 'block_patch'; readonly slideId: string; readonly blockId: string; readonly patch: BlockPatchChanges; }
export interface BlockLockOp { readonly op: 'block_lock'; readonly slideId: string; readonly blockId: string; readonly locked: boolean; }
export interface MorphLinkOp { readonly op: 'morph_link'; readonly slideId: string; readonly blockId: string; readonly morphId: string | null; readonly partRole?: string; }

export type BlockPatchOp =
  | SlideAddOp
  | SlideDeleteOp
  | BlockAddOp
  | BlockModifyOp
  | BlockLockOp
  | MorphLinkOp;

export type DeckPatchOp = BlockPatchOp | SlidePatchOp;

export interface PatchResult {
  readonly ok: boolean;
  readonly deck: DeckIR;
  readonly conflict?: LockConflict;
  readonly diagnostics: readonly DiagnosticItem[];
}

// --- Diagnostics & Layout Lint ---

export type DiagnosticSeverity = 'error' | 'warning' | 'info';
export type DiagnosticCategory =
  | 'schema' | 'overflow' | 'collision' | 'bounds' | 'font' | 'lock' | 'ooxml' | 'template';

export interface DiagnosticItem {
  readonly code: string;
  readonly severity: DiagnosticSeverity;
  readonly category: DiagnosticCategory;
  readonly message: string;
  readonly path?: string;
  readonly slideId?: string;
  readonly blockId?: string;
  readonly relatedBlockId?: string;
  readonly overflow_px?: number;
  readonly fontFamily?: string;
}

export interface OverflowMetric {
  readonly slideId: string;
  readonly blockId: string;
  readonly overflow_px: number;
  readonly estimatedHeightPx: number;
  readonly availableHeightPx: number;
  readonly lineCount: number;
  readonly fontFamily: string;
}

export interface CollisionPair {
  readonly slideId: string;
  readonly blockIdA: string;
  readonly blockIdB: string;
  readonly overlapAreaPx: number;
  readonly overlapBBox: BBox;
}

export interface LintReport {
  readonly ok: boolean;
  readonly deckId: string;
  readonly diagnostics: readonly DiagnosticItem[];
  readonly overflows: readonly OverflowMetric[];
  readonly collision_pairs: readonly CollisionPair[];
  readonly cffFonts: readonly string[];
}

// --- Semantic Tagging, Render Manifest & OOXML Check ---

/** JSON payload encoded after `pptwf:` inside `p:cNvPr/@descr`. */
export interface SemanticDescrTag {
  readonly b: string;
  readonly e?: string;
}

export interface BBoxEntry {
  readonly shapeId: string;
  readonly shapeName: string;
  readonly blockId?: string;
  readonly elementRole?: string;
  /** Normalized 0..1 coordinates relative to slide `p:sldSz`. */
  readonly norm: BBox;
  /** Raw OOXML EMU coordinates from `a:xfrm` / `p:xfrm`. */
  readonly emu: BBox;
}

export interface SlideRenderManifest {
  readonly deckId: string;
  readonly slideId: string;
  readonly slideIndex: number;
  readonly canvas: CanvasSize;
  readonly pptxPath: string;
  readonly htmlPath: string;
  readonly bboxes: readonly BBoxEntry[];
  readonly elapsedMs: number;
}

export interface OoxmlCheckResult {
  readonly ok: boolean;
  readonly pptxPath: string;
  readonly slideCount: number;
  readonly taggedBlockIds: readonly string[];
  readonly issues: readonly DiagnosticItem[];
}

// --- Template Inspection ---

export interface ThemeColorScheme {
  readonly name: string;
  readonly colors: Readonly<Record<string, string>>;
}

export interface ThemeFontScheme {
  readonly name: string;
  readonly majorLatin: string;
  readonly majorEastAsian?: string;
  readonly minorLatin: string;
  readonly minorEastAsian?: string;
}

export interface TemplateLayoutInfo {
  readonly layoutId: string;
  readonly name: string;
  readonly partPath: string;
  readonly placeholderTypes: readonly string[];
}

export interface TemplateSampleSlideInfo {
  readonly slideNumber: number;
  readonly partPath: string;
  readonly layoutPath?: string;
  readonly shapeCount: number;
  readonly isClonableSample: boolean;
}

export interface FontRiskItem {
  readonly fontFamily: string;
  readonly source: 'embedded' | 'theme' | 'slide';
  readonly isCffOtf: boolean;
  readonly partPath?: string;
  readonly message: string;
}

export interface TemplateManifest {
  readonly templatePath: string;
  readonly format: 'pptx' | 'potx';
  readonly slideSizeEmu: { readonly cx: number; readonly cy: number };
  readonly canvas: CanvasSize;
  readonly colorScheme: ThemeColorScheme;
  readonly fontScheme: ThemeFontScheme;
  readonly layouts: readonly TemplateLayoutInfo[];
  readonly sampleSlides: readonly TemplateSampleSlideInfo[];
  readonly fontRisks: readonly FontRiskItem[];
  readonly hasCffFontRisk: boolean;
}

// --- Multi-Stream Workspace & Carbon/AntD 4-Card Style Profile ---

export type StreamPreset = 'research' | 'competition' | 'custom';
export type DensityLevel = 'high' | 'balanced' | 'spacious';

export interface PaletteProfile {
  readonly mode: 'light' | 'dark';
  readonly canvasHex: string;
  readonly surfaceHex: string;
  readonly primaryAccentHex: string;
  readonly textPrimaryHex: string;
  readonly textSecondaryHex: string;
  readonly borderHex: string;
  readonly minContrastRatio: number;
}

export interface TypographyProfile {
  readonly fontFamily: string;
  readonly monoFontFamily: string;
  readonly titlePt: number;
  readonly cardTitlePt: number;
  readonly bodyPt: number;
  readonly footnotePt: number;
  readonly lineHeight: number;
  readonly tabularNums: boolean;
}

export interface LayoutGridProfile {
  readonly columns: 16 | 24;
  readonly baseUnitPx: number;
  readonly gutterPx: number;
  readonly marginPx: number;
  readonly enforceKeyLines: boolean;
}

export interface StyleProfile {
  readonly schemaVersion: typeof IR_SCHEMA_VERSION;
  readonly preset: StreamPreset;
  readonly density: DensityLevel;
  readonly palette: PaletteProfile;
  readonly typography: TypographyProfile;
  readonly layoutGrid: LayoutGridProfile;
}

export interface WorkspaceConfig {
  readonly schemaVersion: typeof IR_SCHEMA_VERSION;
  readonly streamId: string;
  readonly name: string;
  readonly preset: StreamPreset;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly defaultCanvas: CanvasSize;
  readonly activeTemplatePath?: string;
  readonly directories: {
    readonly templates: 'templates';
    readonly references: 'references';
    readonly decks: 'decks';
  };
}
