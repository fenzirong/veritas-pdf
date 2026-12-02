/**
 * VeritasPDF Shared Domain Contracts
 * Referenced architectures:
 * - Zotero PDF Reader: normalized [0..1] page-space annotations
 * - PDFMathTranslate (pdf2zh): formula/citation placeholder protection & glossary-locked translation
 * - Readest: Tauri v2 cross-platform Windows + Android responsive reader
 */

export interface NormalizedRect {
  /** All coordinates normalized in [0, 1] relative to page width & height */
  x: number;
  y: number;
  width: number;
  height: number;
}

export type AnnotationType = 'highlight' | 'underline' | 'strikethrough' | 'area' | 'note';

export type AnnotationColor = 'yellow' | 'green' | 'blue' | 'pink' | 'purple';

export interface PdfAnnotation {
  id: string;
  docId: string;
  pageNumber: number;
  type: AnnotationType;
  color: AnnotationColor;
  rects: NormalizedRect[];
  selectedText: string;
  comment: string;
  tags: string[];
  createdAt: number;
  updatedAt: number;
}

export interface PdfDocumentMeta {
  id: string;
  title: string;
  fileName: string;
  fileSize: number;
  pageCount: number;
  lastPage: number;
  addedAt: number;
  lastOpenedAt: number;
}

export interface OutlineItem {
  title: string;
  pageNumber: number | null;
  children: OutlineItem[];
}

export type ParagraphKind = 'heading' | 'body' | 'caption' | 'footnote' | 'formula' | 'list';

export interface ExtractedParagraph {
  id: string;
  pageNumber: number;
  indexOnPage: number;
  column: number;
  kind: ParagraphKind;
  text: string;
  /** Bounding box normalized [0, 1] */
  bbox: NormalizedRect;
}

export interface ProtectedToken {
  placeholder: string; // e.g. "{v0}"
  original: string;
  kind: 'formula' | 'code' | 'citation' | 'url' | 'doi';
}

export interface MaskedTextResult {
  maskedText: string;
  tokens: ProtectedToken[];
}

export interface GlossaryEntry {
  id: string;
  /** Optional document scope; null means global glossary */
  docId: string | null;
  sourceTerm: string;
  targetTerm: string;
  domain?: string;
  notes?: string;
  caseSensitive?: boolean;
  createdAt: number;
}

export type TranslationProviderKind = 'openai-compatible' | 'deepl' | 'ollama' | 'demo-rigorous';

export type TranslationDomain = 'academic' | 'computer-science' | 'medicine' | 'law' | 'finance' | 'general';

export interface TranslationConfig {
  provider: TranslationProviderKind;
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  sourceLang: string; // 'auto' | 'en' | 'zh' | 'ja' | 'de' | 'fr'
  targetLang: string; // 'zh-CN' | 'en' | 'ja' | ...
  domain: TranslationDomain;
  temperature: number;
  strictMode: boolean;
  /** Concurrency for full-document translation */
  maxConcurrency: number;
  /** Include neighboring paragraph context for rigor */
  includeContext: boolean;
  /** Use Tauri native HTTP proxy when running inside Tauri (Windows/Android) */
  useNativeProxy: boolean;
}

export type QASeverity = 'error' | 'warning';

export interface QAIssue {
  code:
    | 'MISSING_PLACEHOLDER'
    | 'EXTRA_PLACEHOLDER'
    | 'NUMBER_MISMATCH'
    | 'GLOSSARY_VIOLATION'
    | 'LENGTH_ANOMALY'
    | 'UNTRANSLATED_OUTPUT';
  severity: QASeverity;
  message: string;
  detail?: string;
}

export interface TranslationQAReport {
  passed: boolean;
  score: number; // 0..100
  issues: QAIssue[];
}

export interface WordTranslationResult {
  word: string;
  contextSentence: string;
  phonetic?: string;
  partOfSpeech?: string;
  contextualMeaning: string;
  literalMeaning?: string;
  domainNotes?: string;
  alternatives: string[];
  qa: TranslationQAReport;
  provider: TranslationProviderKind;
  cached: boolean;
}

export interface ParagraphTranslationResult {
  paragraphId: string;
  pageNumber: number;
  sourceText: string;
  translatedText: string;
  notes?: string;
  qa: TranslationQAReport;
  provider: TranslationProviderKind;
  model: string;
  cached: boolean;
  translatedAt: number;
}

export type FullDocJobStatus = 'idle' | 'running' | 'paused' | 'completed' | 'cancelled' | 'error';

export interface FullDocTranslationProgress {
  status: FullDocJobStatus;
  totalParagraphs: number;
  completedParagraphs: number;
  cachedHits: number;
  failedParagraphs: number;
  qaWarnings: number;
  currentPage: number;
  startedAt: number | null;
  errorMessage?: string;
}

export interface TextSelectionInfo {
  text: string;
  pageNumber: number;
  rects: NormalizedRect[];
  /** Surrounding sentence or paragraph for rigorous contextual translation */
  contextText: string;
  /** Viewport anchor for popover positioning */
  anchorX: number;
  anchorY: number;
}

export type SidebarTab = 'library' | 'thumbnails' | 'outline' | 'bookmarks' | 'annotations' | 'glossary' | 'vocab';
export type RightPanelTab = 'paragraph' | 'fulldoc' | 'assistant' | 'mindmap' | 'citations' | 'qa';
export type ReaderViewMode = 'single' | 'bilingual-side' | 'bilingual-overlay' | 'bilingual-interleaved';
export type PdfCanvasFilter = 'none' | 'dark-invert' | 'sepia' | 'high-contrast';
export type PageLayoutMode = 'single-page' | 'two-page-spread';
export type CitationStyle = 'bibtex' | 'gbt7714' | 'apa' | 'ieee';
export type TtsMode = 'source' | 'translated' | 'bilingual';

export interface PdfBookmark {
  id: string;
  docId: string;
  pageNumber: number;
  label: string;
  createdAt: number;
}

export interface ExtractedPaperMetadata {
  title: string;
  authors: string[];
  year: string;
  doi?: string;
  arxivId?: string;
  venue?: string;
  references: string[];
}

export interface ReadingStats {
  docId: string;
  totalSeconds: number;
  visitedPages: number[];
  lastActiveAt: number;
}

export interface MindMapNode {
  id: string;
  label: string;
  detail?: string;
  kind: 'root' | 'group' | 'annotation' | 'term';
  pageNumber?: number;
  color?: AnnotationColor;
  children: MindMapNode[];
}

export interface SearchMatch {
  id: string;
  pageNumber: number;
  paragraphId: string;
  matchText: string;
  snippetBefore: string;
  snippetAfter: string;
}

export interface ExtractedTermCandidate {
  sourceTerm: string;
  suggestedTarget: string;
  frequency: number;
  kind: 'acronym' | 'phrase' | 'technical';
  sampleContext: string;
}

export interface GroundedCitation {
  pageNumber: number;
  paragraphId: string;
  excerpt: string;
}

export interface PaperDigest {
  title: string;
  researchQuestion: string;
  methodology: string;
  keyContributions: string[];
  quantitativeFindings: string[];
  limitations: string[];
  citations: GroundedCitation[];
  provider: TranslationProviderKind;
  generatedAt: number;
}

export interface DocumentQAMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  citations: GroundedCitation[];
  createdAt: number;
}

export interface DualTranslationComparison {
  paragraphId: string;
  strictResult: ParagraphTranslationResult;
  fluentResult: ParagraphTranslationResult;
}

export type BrushKind = 'fountain' | 'ballpoint' | 'dashed' | 'dotted' | 'highlighter';
export type ShapeKind = 'rect' | 'ellipse' | 'line' | 'arrow';
export type MarginPaperPattern = 'blank' | 'grid' | 'dots' | 'ruled';
export type StudyTapeStyle = 'grid-blue' | 'warm-yellow' | 'sage-green' | 'slate-mask';

export interface PdfMarginConfig {
  /** Extra margin ratios relative to PDF page dimensions (0..0.6) */
  top: number;
  right: number;
  bottom: number;
  left: number;
  pattern: MarginPaperPattern;
}

export interface NoteLayer {
  id: string;
  name: string;
  visible: boolean;
  locked: boolean;
  order: number;
}

export interface PenPreset {
  id: string;
  name: string;
  brush: BrushKind;
  color: string;
  width: number;
  opacity: number;
}

export interface StudyTape {
  id: string;
  docId: string;
  pageNumber: number;
  layerId: string;
  rect: NormalizedRect;
  style: StudyTapeStyle;
  revealed: boolean;
  label?: string;
  createdAt: number;
}

export interface CanvasShape {
  id: string;
  docId: string;
  pageNumber: number;
  layerId: string;
  kind: ShapeKind;
  rect: NormalizedRect;
  color: string;
  width: number;
  createdAt: number;
}

export interface CanvasTextBox {
  id: string;
  docId: string;
  pageNumber: number;
  layerId: string;
  x: number;
  y: number;
  width: number;
  text: string;
  color: string;
  fontSize: number;
  createdAt: number;
  updatedAt: number;
}

export interface CanvasSticker {
  id: string;
  docId: string;
  pageNumber: number;
  layerId: string;
  x: number;
  y: number;
  stickerId: string;
  emoji: string;
  label: string;
  scale: number;
  createdAt: number;
}

export interface AudioMemo {
  id: string;
  docId: string;
  pageNumber: number;
  title: string;
  durationSec: number;
  dataUrl: string;
  mimeType: string;
  createdAt: number;
}

export interface InkPoint {
  /** Normalized [0, 1] page/canvas coordinates */
  x: number;
  y: number;
}

export interface InkStroke {
  id: string;
  docId: string;
  pageNumber: number;
  color: string;
  /** Stroke width as px at scale 1 */
  width: number;
  opacity: number;
  brush?: BrushKind;
  layerId?: string;
  points: InkPoint[];
  createdAt: number;
}

export interface PdfImageClip {
  id: string;
  docId: string;
  pageNumber: number;
  rect: NormalizedRect;
  dataUrl: string;
  caption: string;
  createdAt: number;
}

export type SyncProtocol = 'webdav' | 'ftp';

export interface SyncConfig {
  enabled: boolean;
  protocol: SyncProtocol;
  /** WebDAV URL (e.g. https://dav.jianguoyun.com/dav/) or FTP host (e.g. 192.168.1.10) */
  endpoint: string;
  /** FTP port (default 21); ignored for WebDAV */
  port: number;
  username: string;
  password: string;
  /** Remote directory path (e.g. /veritas-pdf) */
  remotePath: string;
  /** Whether to also sync PDF binary files or metadata/annotations/glossary only */
  syncPdfFiles: boolean;
  autoSyncOnStart: boolean;
  lastSyncedAt: number | null;
}

export interface RemoteFileEntry {
  name: string;
  path: string;
  size?: number;
  isDir: boolean;
  modifiedAt?: string;
}

export interface VeritasSyncBundle {
  schemaVersion: 1;
  exportedAt: number;
  deviceName: string;
  annotations: PdfAnnotation[];
  glossary: GlossaryEntry[];
  bookmarks: PdfBookmark[];
  readingStats: ReadingStats[];
  inkStrokes: InkStroke[];
  imageClips: PdfImageClip[];
  vocabCards: VocabCard[];
}

export type VocabMastery = 'new' | 'learning' | 'mastered';

export interface VocabCard {
  id: string;
  docId: string | null;
  word: string;
  phonetic?: string;
  meaning: string;
  contextSentence: string;
  pageNumber?: number;
  mastery: VocabMastery;
  reviewCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface FeatureFlags {
  annotations: boolean;
  wordTranslation: boolean;
  paragraphTranslation: boolean;
  fullDocTranslation: boolean;
  dualStyleCompare: boolean;
  translationQA: boolean;
  glossary: boolean;
  aiPaperAssistant: boolean;
  mindMap: boolean;
  citations: boolean;
  fullTextSearch: boolean;
  thumbnails: boolean;
  bookmarksAndStats: boolean;
  bilingualTts: boolean;
  eyeCareAndRotation: boolean;
  readingRuler: boolean;
  pomodoroTimer: boolean;
  inkDrawing: boolean;
  screenshotClip: boolean;
  cloudSync: boolean;
  vocabularyBook: boolean;
  autoScroll: boolean;
  /** StarNote signature note-taking features */
  studyTape: boolean;
  pdfMarginExpand: boolean;
  noteLayers: boolean;
  laserPointer: boolean;
  lassoAndShapes: boolean;
  audioNotes: boolean;
  stickers: boolean;
}

export interface AppSettings {
  theme: 'dark' | 'light' | 'sepia';
  pdfCanvasFilter?: PdfCanvasFilter;
  defaultScale: number;
  defaultAnnotationColor: AnnotationColor;
  showInlineTranslationOverlay: boolean;
  translation: TranslationConfig;
  features?: FeatureFlags;
  sync?: SyncConfig;
}
