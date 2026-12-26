/**
 * M3 shared type contracts: Cross-slide Morph flattening & OOXML sanitization,
 * 6-dimension Preflight & Pacing budget, Exemplar library, and Slice export.
 * Shared single source of truth across core, ooxml, server, UI, and tests.
 */

import type {
  BBox,
  BlockKind,
  DeckIR,
  DiagnosticItem,
  LintReport,
  MorphEnterMode,
  OoxmlCheckResult,
  ShapePreset,
  SlideIR,
  TargetHost,
} from './ir.ts';

// --- Morph Tiers, Flattening Plan & Cross-Slide Links ---

export type MorphTier = 'tier1_native' | 'tier2_degraded' | 'tier3_unsupported';
export type MorphLinkStatus = 'paired' | 'non_adjacent' | 'orphan' | 'degraded' | 'unsupported';

export interface MorphAnchorSpec {
  readonly slideIndex: number;
  readonly slideNumber: number;
  readonly slideId: string;
  readonly blockId: string;
  readonly parentBlockId?: string;
  readonly kind: BlockKind;
  readonly morphId: string;
  readonly partRole?: string;
  /** Exact OOXML `p:cNvPr/@name` (e.g. `!!hero` or `!!card1__title`), present only when whitelisted. */
  readonly morphName?: string;
  readonly tier: MorphTier;
  readonly whitelisted: boolean;
  readonly isGhost?: boolean;
  readonly bbox: BBox;
  readonly reason?: string;
}

export interface MorphGhostSpec {
  readonly slideIndex: number;
  readonly slideNumber: number;
  readonly slideId: string;
  readonly ghostBlockId: string;
  readonly targetSlideId: string;
  readonly targetBlockId: string;
  readonly morphId: string;
  readonly partRole?: string;
  readonly morphName: string;
  readonly bbox: BBox;
  readonly preset: ShapePreset;
}

export interface MorphLinkOccurrence {
  readonly slideIndex: number;
  readonly slideId: string;
  readonly blockId: string;
  readonly parentBlockId?: string;
  readonly kind: BlockKind;
  readonly partRole?: string;
  readonly morphName?: string;
  readonly tier: MorphTier;
  readonly morphEnter?: MorphEnterMode;
  readonly reason?: string;
}

export interface MorphLinkEntry {
  readonly morphId: string;
  readonly colorHex: string;
  readonly status: MorphLinkStatus;
  readonly tier: MorphTier;
  readonly slideIds: readonly string[];
  readonly pairedSlideTransitions: readonly {
    readonly fromSlideId: string;
    readonly toSlideId: string;
  }[];
  readonly occurrences: readonly MorphLinkOccurrence[];
  readonly warnings: readonly string[];
}

export interface MorphLinkReport {
  readonly deckId: string;
  readonly targetHost: TargetHost;
  readonly entries: readonly MorphLinkEntry[];
  readonly pairedCount: number;
  readonly orphanMorphIds: readonly string[];
  readonly degradedMorphIds: readonly string[];
  readonly unsupportedMorphIds: readonly string[];
  readonly flattenedCardIds: readonly string[];
  readonly vectorMorphChartIds: readonly string[];
  readonly morphSlideIds: readonly string[];
}

export interface SlideMorphPlan {
  readonly slideIndex: number;
  readonly slideNumber: number;
  readonly slideId: string;
  readonly enableMorphTransition: boolean;
  readonly morphDurationMs: number;
  readonly targetHost: TargetHost;
  /** Per-slide whitelist: `blockId -> !!<morphId>[__<partRole>]`. */
  readonly whitelist: ReadonlyMap<string, string>;
  readonly anchors: readonly MorphAnchorSpec[];
  /** Ghost anchor shapes injected onto this slide for Tier-1 blocks entering on `slideIndex + 1`. */
  readonly ghosts: readonly MorphGhostSpec[];
}

export interface FlattenedMorphPlan {
  readonly deckId: string;
  readonly compiledDeck: DeckIR;
  readonly slides: readonly SlideMorphPlan[];
  /** 1-based slideNumber -> Map<blockId, exact `!!...` shape name>. */
  readonly whitelistBySlide: ReadonlyMap<number, ReadonlyMap<string, string>>;
  /** 1-based slideNumbers that must carry `<mc:AlternateContent>` `p159:morph` + Fallback fade. */
  readonly morphSlideNumbers: readonly number[];
  readonly flattenedCardIds: readonly string[];
  readonly unflattenedCardIds: readonly string[];
  readonly vectorMorphChartIds: readonly string[];
  readonly parentByFlattenedBlockId: ReadonlyMap<string, string>;
  readonly orphanMorphIds: readonly string[];
  readonly ghosts: readonly MorphGhostSpec[];
  readonly anchors: readonly MorphAnchorSpec[];
  readonly diagnostics: readonly DiagnosticItem[];
}

// --- Deterministic OOXML Morph Post-Processing ---

export interface OoxmlLeakEntry {
  readonly slideNumber: number;
  readonly shapeId: string;
  readonly blockId?: string;
  readonly originalName: string;
  readonly sanitizedName: string;
}

export interface OoxmlPostProcResult {
  readonly pptxPath: string;
  readonly modified: boolean;
  readonly slideCount: number;
  readonly appliedMorphNameCount: number;
  readonly strippedLeakCount: number;
  readonly strippedLeaks: readonly OoxmlLeakEntry[];
  readonly morphTransitionSlides: readonly number[];
  readonly removedBareTransitionCount: number;
  readonly injectedGhostCount: number;
  readonly flattenedCardIds: readonly string[];
}

// --- 6-Dimension Preflight Gate & Speaking Pacing Budget ---

export type PreflightSeverity = 'pass' | 'warn' | 'error';
export type PreflightDimension = 'layout' | 'fonts' | 'morph' | 'citations' | 'pacing' | 'template';

export interface PreflightCheckItem {
  readonly id: string;
  readonly dimension: PreflightDimension;
  readonly title: string;
  readonly severity: PreflightSeverity;
  readonly summary: string;
  readonly details: readonly string[];
  readonly affectedSlideIds?: readonly string[];
  readonly affectedBlockIds?: readonly string[];
}

export interface SlidePacingEntry {
  readonly slideIndex: number;
  readonly slideId: string;
  readonly title: string;
  readonly cjkCharCount: number;
  readonly latinWordCount: number;
  readonly visualElementCount: number;
  readonly notesWordCount: number;
  readonly estimatedSeconds: number;
  readonly severity: PreflightSeverity;
  readonly hint?: string;
}

export interface PacingBudgetReport {
  readonly totalEstimatedSeconds: number;
  readonly budgetSeconds?: number;
  readonly utilizationRatio?: number;
  readonly deltaSeconds?: number;
  readonly severity: PreflightSeverity;
  readonly summary: string;
  readonly slides: readonly SlidePacingEntry[];
}

export interface CitationCoverageSummary {
  readonly totalResearchBlocks: number;
  readonly citedBlocks: number;
  readonly missingBlockIds: readonly string[];
  readonly ratio: number;
}

export interface PreflightReport {
  readonly ok: boolean;
  readonly deckId: string;
  readonly targetHost: TargetHost;
  readonly severity: PreflightSeverity;
  readonly checkedAt: string;
  readonly errorCount: number;
  readonly warnCount: number;
  readonly passCount: number;
  readonly checks: readonly PreflightCheckItem[];
  readonly lint: LintReport;
  readonly cffFonts: readonly string[];
  readonly flattenedCardIds: readonly string[];
  readonly morphLinks: MorphLinkReport;
  readonly citationCoverage: CitationCoverageSummary;
  readonly pacing: PacingBudgetReport;
  readonly templateHasCffRisk?: boolean;
  readonly templateSampleSlideCount?: number;
}

// --- Exemplar Slide Library & Fast Slice Export ---

export interface ExemplarSlide {
  readonly exemplarId: string;
  readonly streamId: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly sourceDeckId?: string;
  readonly sourceSlideId?: string;
  readonly blockCount: number;
  readonly slide: SlideIR;
}

export interface SliceExportResult {
  readonly ok: boolean;
  readonly deckId: string;
  readonly targetSlideId: string;
  readonly slideIds: readonly string[];
  readonly slideIndices: readonly number[];
  readonly pptxPath: string;
  readonly elapsedMs: number;
  readonly postProc: OoxmlPostProcResult;
  readonly ooxmlCheck?: OoxmlCheckResult;
}
