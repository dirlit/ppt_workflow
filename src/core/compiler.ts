/**
 * Core compiler facade unifying IR schema validation, SFNT layout linting,
 * template inspection, M3 Morph flattening, OfficeCLI clean-room compilation,
 * OOXML Morph sanitization, slice export, bbox extraction, and OOXML verification.
 */

import type {
  BBoxEntry,
  DeckIR,
  LintReport,
  OoxmlCheckResult,
  SlideRenderManifest,
  TemplateManifest,
} from '../types/ir.ts';
import type {
  FlattenedMorphPlan,
  OoxmlPostProcResult,
  SliceExportResult,
} from '../types/morph.ts';
import {
  extractAllSlideBBoxes as defaultExtractAllSlideBBoxes,
  extractSlideBBoxes as defaultExtractSlideBBoxes,
} from '../ooxml/bbox-extract.ts';
import { planDeckMorph } from '../ooxml/morph-flatten.ts';
import {
  postProcessMorphPptx as defaultPostProcessMorphPptx,
} from '../ooxml/ooxml-postproc.ts';
import {
  checkOoxmlPackage as defaultCheckOoxmlPackage,
  type OoxmlCheckOptions,
} from '../ooxml/ooxml-check.ts';
import {
  inspectTemplate as defaultInspectTemplate,
  type InspectTemplateOptions,
} from '../ooxml/template-inspect.ts';
import {
  compileDeckToPptx as defaultCompileDeckToPptx,
  renderSlideSlice as defaultRenderSlideSlice,
  type BuildDeckResult,
  type CompileOptions,
  type RenderSlideOptions,
} from '../sidecar/officecli-adapter.ts';
import {
  assertValidDeckIR,
  flattenSlideBlocks,
  validateDeckIR,
} from './ir-schema.ts';
import { lintDeckLayout, type LayoutLintOptions } from './layout-lint.ts';
import {
  exportSlideSlice,
  type SliceExportRequest,
} from './slice-export.ts';

export type { SliceExportRequest } from './slice-export.ts';

export interface CompilerDependencies {
  readonly binaryPath?: string;
  readonly lockPath?: string;
  readonly locale?: string;
  readonly verifyBinaryHash?: boolean;
  readonly lintOptions?: LayoutLintOptions;
  readonly compileDeckToPptx?: (deck: DeckIR, options: CompileOptions) => Promise<BuildDeckResult>;
  readonly renderSlideSlice?: (deck: DeckIR, options: RenderSlideOptions) => Promise<SlideRenderManifest>;
  readonly postProcessMorphPptx?: (pptxPath: string, plan: FlattenedMorphPlan) => Promise<OoxmlPostProcResult>;
  readonly extractSlideBBoxes?: (pptxPath: string, slideIndex?: number) => Promise<readonly BBoxEntry[]>;
  readonly extractAllSlideBBoxes?: (pptxPath: string) => Promise<ReadonlyMap<number, readonly BBoxEntry[]>>;
  readonly checkOoxmlPackage?: (pptxPath: string, options?: OoxmlCheckOptions) => Promise<OoxmlCheckResult>;
  readonly inspectTemplate?: (templatePath: string, options?: InspectTemplateOptions) => Promise<TemplateManifest>;
}

export interface RenderSlideRequest {
  readonly slideIndex?: number;
  readonly slideId?: string;
  readonly outputPptxPath: string;
  readonly outputHtmlPath: string;
  readonly templatePath?: string;
  readonly locale?: string;
  readonly binaryPath?: string;
  readonly lockPath?: string;
  readonly verifyBinaryHash?: boolean;
  readonly lintOptions?: LayoutLintOptions;
  readonly verifyOoxml?: boolean;
}

export interface RenderSlideOutcome {
  readonly ok: boolean;
  readonly manifest: SlideRenderManifest;
  readonly lint: LintReport;
  readonly ooxmlCheck?: OoxmlCheckResult;
}

export interface BuildDeckRequest {
  readonly outputPptxPath: string;
  readonly templatePath?: string;
  readonly locale?: string;
  readonly binaryPath?: string;
  readonly lockPath?: string;
  readonly verifyBinaryHash?: boolean;
  readonly lintOptions?: LayoutLintOptions;
  readonly failOnLintError?: boolean;
  readonly verifyOoxml?: boolean;
}

export interface BuildDeckOutcome {
  readonly ok: boolean;
  readonly deckId: string;
  readonly lint: LintReport;
  readonly build?: BuildDeckResult;
  readonly morphPlan?: FlattenedMorphPlan;
  readonly postProc?: OoxmlPostProcResult;
  readonly ooxmlCheck?: OoxmlCheckResult;
  readonly bboxesBySlide?: ReadonlyMap<number, readonly BBoxEntry[]>;
}

export interface CoreCompiler {
  lintDeck(deck: unknown, options?: LayoutLintOptions): LintReport;
  inspectTemplate(templatePath: string, options?: InspectTemplateOptions): Promise<TemplateManifest>;
  renderSlide(deck: DeckIR, request: RenderSlideRequest): Promise<RenderSlideOutcome>;
  buildDeck(deck: DeckIR, request: BuildDeckRequest): Promise<BuildDeckOutcome>;
  buildSlice(deck: DeckIR, request: SliceExportRequest): Promise<SliceExportResult>;
}

function resolveSlideIndex(deck: DeckIR, request: RenderSlideRequest): number {
  if (request.slideId !== undefined) {
    const found = deck.slides.findIndex((s) => s.slideId === request.slideId);
    if (found < 0) {
      throw new Error(`Slide "${request.slideId}" not found in deck "${deck.deckId}".`);
    }
    return found;
  }
  const idx = request.slideIndex ?? 0;
  if (!Number.isInteger(idx) || idx < 0 || idx >= deck.slides.length) {
    throw new Error(`slideIndex ${idx} out of range for deck "${deck.deckId}" (${deck.slides.length} slides).`);
  }
  return idx;
}

function collectDeckBlockIds(deck: DeckIR): string[] {
  const ids: string[] = [];
  for (const slide of deck.slides) {
    for (const blk of flattenSlideBlocks(slide)) {
      ids.push(blk.blockId);
    }
  }
  return ids;
}

function mergeLintOptions(base?: LayoutLintOptions, override?: LayoutLintOptions): LayoutLintOptions | undefined {
  if (!base && !override) return undefined;
  return { ...(base ?? {}), ...(override ?? {}) };
}

function buildCompileOptions(
  deps: CompilerDependencies,
  req: {
    readonly outputPptxPath: string;
    readonly templatePath?: string;
    readonly locale?: string;
    readonly binaryPath?: string;
    readonly lockPath?: string;
    readonly verifyBinaryHash?: boolean;
  },
  deckTemplatePath?: string,
): CompileOptions {
  const binaryPath = req.binaryPath ?? deps.binaryPath;
  const lockPath = req.lockPath ?? deps.lockPath;
  const locale = req.locale ?? deps.locale;
  const templatePath = req.templatePath ?? deckTemplatePath;
  const verifyBinaryHash = req.verifyBinaryHash ?? deps.verifyBinaryHash;

  return {
    outputPptxPath: req.outputPptxPath,
    ...(binaryPath !== undefined ? { binaryPath } : {}),
    ...(lockPath !== undefined ? { lockPath } : {}),
    ...(locale !== undefined ? { locale } : {}),
    ...(templatePath !== undefined ? { templatePath } : {}),
    ...(verifyBinaryHash !== undefined ? { verifyBinaryHash } : {}),
  };
}

/** Creates a configured CoreCompiler facade with explicit sidecar/OOXML dependency injection. */
export function createCompiler(deps: CompilerDependencies = {}): CoreCompiler {
  const compileFn = deps.compileDeckToPptx ?? defaultCompileDeckToPptx;
  const renderFn = deps.renderSlideSlice ?? defaultRenderSlideSlice;
  const postProcFn = deps.postProcessMorphPptx ?? defaultPostProcessMorphPptx;
  const extractAllFn = deps.extractAllSlideBBoxes ?? defaultExtractAllSlideBBoxes;
  const extractOneFn = deps.extractSlideBBoxes ?? defaultExtractSlideBBoxes;
  const checkFn = deps.checkOoxmlPackage ?? defaultCheckOoxmlPackage;
  const inspectFn = deps.inspectTemplate ?? defaultInspectTemplate;

  return {
    lintDeck(deck: unknown, options?: LayoutLintOptions): LintReport {
      const validated = validateDeckIR(deck);
      if (!validated.ok || !validated.value) {
        const rawId =
          typeof deck === 'object' && deck !== null && 'deckId' in deck && typeof (deck as { deckId?: unknown }).deckId === 'string'
            ? (deck as { deckId: string }).deckId
            : 'unknown';
        return {
          ok: false,
          deckId: rawId,
          diagnostics: validated.errors,
          overflows: [],
          collision_pairs: [],
          cffFonts: [],
        };
      }
      return lintDeckLayout(validated.value, mergeLintOptions(deps.lintOptions, options));
    },

    async inspectTemplate(templatePath: string, options?: InspectTemplateOptions): Promise<TemplateManifest> {
      return inspectFn(templatePath, options);
    },

    async renderSlide(deck: DeckIR, request: RenderSlideRequest): Promise<RenderSlideOutcome> {
      const validDeck = assertValidDeckIR(deck);
      const slideIndex = resolveSlideIndex(validDeck, request);
      const targetSlide = validDeck.slides[slideIndex];
      const sliceDeck: DeckIR = { ...validDeck, slides: [targetSlide] };
      const lint = lintDeckLayout(sliceDeck, mergeLintOptions(deps.lintOptions, request.lintOptions));

      const baseCompile = buildCompileOptions(deps, request, validDeck.templatePath);
      const rawManifest = await renderFn(validDeck, {
        ...baseCompile,
        slideIndex,
        outputHtmlPath: request.outputHtmlPath,
      });

      const bboxes =
        rawManifest.bboxes.length > 0 || !deps.extractSlideBBoxes
          ? rawManifest.bboxes
          : await extractOneFn(rawManifest.pptxPath, 1);
      const manifest: SlideRenderManifest = { ...rawManifest, bboxes };

      const shouldVerify = request.verifyOoxml ?? true;
      const ooxmlCheck = shouldVerify
        ? await checkFn(manifest.pptxPath, {
            expectedBlockIds: flattenSlideBlocks(targetSlide).map((b) => b.blockId),
          })
        : undefined;

      return {
        ok: ooxmlCheck ? ooxmlCheck.ok : true,
        manifest,
        lint,
        ...(ooxmlCheck !== undefined ? { ooxmlCheck } : {}),
      };
    },

    async buildDeck(deck: DeckIR, request: BuildDeckRequest): Promise<BuildDeckOutcome> {
      const validDeck = assertValidDeckIR(deck);
      const lint = lintDeckLayout(validDeck, mergeLintOptions(deps.lintOptions, request.lintOptions));

      if (request.failOnLintError && !lint.ok) {
        return { ok: false, deckId: validDeck.deckId, lint };
      }

      const morphPlan = planDeckMorph(validDeck);
      const compileOpts = buildCompileOptions(deps, request, validDeck.templatePath);
      const build = await compileFn(morphPlan.compiledDeck, compileOpts);
      const postProc = await postProcFn(build.pptxPath, morphPlan);
      const bboxesBySlide = await extractAllFn(build.pptxPath);

      const shouldVerify = request.verifyOoxml ?? true;
      const ooxmlCheck = shouldVerify
        ? await checkFn(build.pptxPath, {
            expectedBlockIds: collectDeckBlockIds(validDeck),
            morphWhitelistBySlide: morphPlan.whitelistBySlide,
            requireMorphSlides: morphPlan.morphSlideNumbers,
          })
        : undefined;

      const ok = (ooxmlCheck ? ooxmlCheck.ok : true) && (!request.failOnLintError || lint.ok);
      return {
        ok,
        deckId: validDeck.deckId,
        lint,
        build,
        morphPlan,
        postProc,
        ...(ooxmlCheck !== undefined ? { ooxmlCheck } : {}),
        bboxesBySlide,
      };
    },

    async buildSlice(deck: DeckIR, request: SliceExportRequest): Promise<SliceExportResult> {
      const mergedReq: SliceExportRequest = {
        ...request,
        ...(request.binaryPath === undefined && deps.binaryPath !== undefined ? { binaryPath: deps.binaryPath } : {}),
        ...(request.lockPath === undefined && deps.lockPath !== undefined ? { lockPath: deps.lockPath } : {}),
        ...(request.locale === undefined && deps.locale !== undefined ? { locale: deps.locale } : {}),
        ...(request.verifyBinaryHash === undefined && deps.verifyBinaryHash !== undefined
          ? { verifyBinaryHash: deps.verifyBinaryHash }
          : {}),
      };
      return exportSlideSlice(deck, mergedReq, {
        compileDeckToPptx: compileFn,
        postProcessMorphPptx: postProcFn,
        checkOoxmlPackage: checkFn,
      });
    },
  };
}

const defaultCompiler = createCompiler();

export function lintDeck(deck: unknown, options?: LayoutLintOptions): LintReport {
  return defaultCompiler.lintDeck(deck, options);
}

export function inspectTemplate(
  templatePath: string,
  options?: InspectTemplateOptions,
): Promise<TemplateManifest> {
  return defaultCompiler.inspectTemplate(templatePath, options);
}

export function renderSlide(deck: DeckIR, request: RenderSlideRequest): Promise<RenderSlideOutcome> {
  return defaultCompiler.renderSlide(deck, request);
}

export function buildDeck(deck: DeckIR, request: BuildDeckRequest): Promise<BuildDeckOutcome> {
  return defaultCompiler.buildDeck(deck, request);
}

export function buildSlice(deck: DeckIR, request: SliceExportRequest): Promise<SliceExportResult> {
  return defaultCompiler.buildSlice(deck, request);
}
