/**
 * Fast Adjacent-Slide Slice Exporter (2–3 slide window) for instant local PowerPoint Morph playback.
 * Slices the DeckIR window around `targetSlideId` and runs the exact Clean-Room compilation,
 * Morph flattening, OOXML leak sanitization, and black-box `ooxml-check` pipeline.
 */

import type { DeckIR, OoxmlCheckResult } from '../types/ir.ts';
import type { FlattenedMorphPlan, OoxmlPostProcResult, SliceExportResult } from '../types/morph.ts';
import { planDeckMorph } from '../ooxml/morph-flatten.ts';
import { postProcessMorphPptx as defaultPostProcessMorphPptx } from '../ooxml/ooxml-postproc.ts';
import { checkOoxmlPackage as defaultCheckOoxmlPackage, type OoxmlCheckOptions } from '../ooxml/ooxml-check.ts';
import {
  compileDeckToPptx as defaultCompileDeckToPptx,
  type BuildDeckResult,
  type CompileOptions,
} from '../sidecar/officecli-adapter.ts';
import { assertValidDeckIR, flattenSlideBlocks } from './ir-schema.ts';

export interface SliceExportRequest {
  readonly slideId: string;
  readonly outputPptxPath: string;
  /** Number of adjacent slides in the preview slice (default: 3, clamped to 1..deck.slides.length). */
  readonly windowSize?: number;
  readonly templatePath?: string;
  readonly locale?: string;
  readonly binaryPath?: string;
  readonly lockPath?: string;
  readonly verifyBinaryHash?: boolean;
  readonly verifyOoxml?: boolean;
}

export interface SliceExportDeps {
  readonly compileDeckToPptx?: (deck: DeckIR, options: CompileOptions) => Promise<BuildDeckResult>;
  readonly postProcessMorphPptx?: (pptxPath: string, plan: FlattenedMorphPlan) => Promise<OoxmlPostProcResult>;
  readonly checkOoxmlPackage?: (pptxPath: string, options?: OoxmlCheckOptions) => Promise<OoxmlCheckResult>;
}

export interface SlideSliceWindow {
  readonly targetIndex: number;
  readonly slideIndices: readonly number[];
  readonly slideIds: readonly string[];
  readonly sliceDeck: DeckIR;
}

/** Selects a contiguous 1..N (default 2–3) slide window centered around `targetSlideId`. */
export function selectSlideSliceWindow(
  deck: DeckIR,
  targetSlideId: string,
  windowSize = 3,
): SlideSliceWindow {
  const total = deck.slides.length;
  if (total === 0) {
    throw new Error(`Deck "${deck.deckId}" has no slides to slice.`);
  }
  const targetIndex = deck.slides.findIndex((s) => s.slideId === targetSlideId);
  if (targetIndex < 0) {
    throw new Error(`Slide "${targetSlideId}" not found in deck "${deck.deckId}".`);
  }

  const rawSize = Number.isFinite(windowSize) ? Math.floor(windowSize) : 3;
  const size = Math.max(1, Math.min(rawSize, total));

  let start: number;
  if (size === 1) {
    start = targetIndex;
  } else if (size === 2) {
    start = targetIndex + 1 < total ? targetIndex : Math.max(0, targetIndex - 1);
  } else {
    const before = Math.floor((size - 1) / 2);
    start = Math.max(0, Math.min(targetIndex - before, total - size));
  }

  const slideIndices: number[] = [];
  for (let i = start; i < start + size; i += 1) {
    slideIndices.push(i);
  }
  const selectedSlides = slideIndices.map((i) => deck.slides[i]);
  return {
    targetIndex,
    slideIndices,
    slideIds: selectedSlides.map((s) => s.slideId),
    sliceDeck: { ...deck, slides: selectedSlides },
  };
}

function collectBlockIds(deck: DeckIR): string[] {
  const ids: string[] = [];
  for (const slide of deck.slides) {
    for (const blk of flattenSlideBlocks(slide)) ids.push(blk.blockId);
  }
  return ids;
}

/** Exports an adjacent 2–3 slide slice `.pptx` with Morph flattening, OOXML sanitization, and check. */
export async function exportSlideSlice(
  deck: DeckIR,
  request: SliceExportRequest,
  deps: SliceExportDeps = {},
): Promise<SliceExportResult> {
  const t0 = performance.now();
  const validDeck = assertValidDeckIR(deck);
  const { slideIndices, slideIds, sliceDeck } = selectSlideSliceWindow(
    validDeck,
    request.slideId,
    request.windowSize ?? 3,
  );

  const compileFn = deps.compileDeckToPptx ?? defaultCompileDeckToPptx;
  const postProcFn = deps.postProcessMorphPptx ?? defaultPostProcessMorphPptx;
  const checkFn = deps.checkOoxmlPackage ?? defaultCheckOoxmlPackage;

  const morphPlan = planDeckMorph(sliceDeck);
  const templatePath = request.templatePath ?? validDeck.templatePath;
  const compileOpts: CompileOptions = {
    outputPptxPath: request.outputPptxPath,
    ...(request.binaryPath !== undefined ? { binaryPath: request.binaryPath } : {}),
    ...(request.lockPath !== undefined ? { lockPath: request.lockPath } : {}),
    ...(request.locale !== undefined ? { locale: request.locale } : {}),
    ...(templatePath !== undefined ? { templatePath } : {}),
    ...(request.verifyBinaryHash !== undefined ? { verifyBinaryHash: request.verifyBinaryHash } : {}),
  };

  const build = await compileFn(morphPlan.compiledDeck, compileOpts);
  const postProc = await postProcFn(build.pptxPath, morphPlan);

  const shouldVerify = request.verifyOoxml ?? true;
  const ooxmlCheck = shouldVerify
    ? await checkFn(build.pptxPath, {
        expectedBlockIds: collectBlockIds(sliceDeck),
        morphWhitelistBySlide: morphPlan.whitelistBySlide,
        requireMorphSlides: morphPlan.morphSlideNumbers,
      })
    : undefined;

  return {
    ok: ooxmlCheck ? ooxmlCheck.ok : true,
    deckId: validDeck.deckId,
    targetSlideId: request.slideId,
    slideIds,
    slideIndices,
    pptxPath: build.pptxPath,
    elapsedMs: Math.round(performance.now() - t0),
    postProc,
    ...(ooxmlCheck !== undefined ? { ooxmlCheck } : {}),
  };
}
