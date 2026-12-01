/**
 * mindMapService.ts — 交互式思维导图数据引擎 + Mermaid / SVG 导出
 *
 * 参考 MarginNote 4 / LiquidText 的「标注结构化」思路：阅读时散落的批注本身是碎片，
 * 只有被重新组织成层级（按页 / 按颜色 / 按标签 / 按术语）才变成可复习的知识骨架。
 *
 * 1. `buildMindMapTree`
 *    - 根节点 = 文档；一级分支 = 分组维度；叶子 = 单条标注（带 pageNumber / color / detail）。
 *    - 术语表非空时追加 `术语表` 分支（kind: 'term'），叶子是「原词 → 译词」。
 *    - 输出完全确定：分组顺序、叶子顺序都有稳定规则，便于快照测试与增量 diff。
 *
 * 2. `exportMindMapToMermaid`
 *    - 合法 `mindmap` 语法；节点 id 一律用 ASCII（`root` / `n0`…），label 用双引号包裹并转义
 *      （`"` `[` `]` `{` `}` `(` `)` `<` `>` `#` 转成 Mermaid 实体），中文/标点/换行都不会破坏解析。
 *
 * 3. `exportMindMapToSvg`
 *    - 独立 `<svg xmlns=...>`，横向树状布局：列 = 深度，行 = 叶子顺序，父节点纵向居中于子节点。
 *    - 连线是三次贝塞尔曲线，节点圆角矩形、按标注颜色着色（左侧色条 + 半透明底），
 *      文字按可用宽度截断加省略号，XML 特殊字符全部转义。
 */

import type { AnnotationColor, GlossaryEntry, MindMapNode, PdfAnnotation } from '../types';

/* -------------------------------------------------------------------------- */
/* 类型                                                                         */
/* -------------------------------------------------------------------------- */

export type MindMapGroupBy = 'page' | 'color' | 'tag';

/** 标注颜色 → 展示用中文名 */
export const COLOR_LABELS: Record<AnnotationColor, string> = {
  yellow: '黄色',
  green: '绿色',
  blue: '蓝色',
  pink: '粉色',
  purple: '紫色',
};

/** 颜色分组的固定顺序（避免受标注创建顺序影响） */
export const COLOR_ORDER: AnnotationColor[] = ['yellow', 'green', 'blue', 'pink', 'purple'];

/** 标注颜色 → SVG 主色 */
export const MINDMAP_COLOR_HEX: Record<AnnotationColor, string> = {
  yellow: '#e0a92b',
  green: '#3f9e6f',
  blue: '#3f7fc4',
  pink: '#cf5f92',
  purple: '#8a6fd4',
};

/** 未打标签的标注归入这个分支 */
const UNTAGGED_LABEL = '未分类';
/** 叶子 label 的字符上限（Mermaid/SVG 里过长的节点没有可读性） */
const LEAF_LABEL_LIMIT = 80;

/* -------------------------------------------------------------------------- */
/* 文本工具                                                                     */
/* -------------------------------------------------------------------------- */

function collapse(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

/** 按字符数截断（CJK 也算 1 个字符），超长补省略号 */
function truncate(value: string, limit: number): string {
  const chars = Array.from(value);
  if (chars.length <= limit) return value;
  return `${chars.slice(0, Math.max(1, limit - 1)).join('').trimEnd()}…`;
}

/** 叶子节点标题：优先原文摘录，其次批注，最后退化到页码 */
function annotationLabel(annotation: PdfAnnotation): string {
  const selected = collapse(annotation.selectedText);
  if (selected) return truncate(selected, LEAF_LABEL_LIMIT);
  const comment = collapse(annotation.comment);
  if (comment) return truncate(comment, LEAF_LABEL_LIMIT);
  const page = Number.isFinite(annotation.pageNumber) ? annotation.pageNumber : 0;
  return `第 ${page} 页标注`;
}

/* -------------------------------------------------------------------------- */
/* 树构建                                                                       */
/* -------------------------------------------------------------------------- */

/** 每个分组分支的中间结构，最后统一转成 MindMapNode */
interface GroupBucket {
  key: string;
  label: string;
  annotations: PdfAnnotation[];
}

function normalizeAnnotations(annotations: PdfAnnotation[]): PdfAnnotation[] {
  return (Array.isArray(annotations) ? annotations : []).filter(
    (annotation): annotation is PdfAnnotation => Boolean(annotation),
  );
}

function pageBuckets(annotations: PdfAnnotation[]): GroupBucket[] {
  const map = new Map<number, PdfAnnotation[]>();
  for (const annotation of annotations) {
    const page = Number.isFinite(annotation.pageNumber) ? annotation.pageNumber : 0;
    const bucket = map.get(page);
    if (bucket) bucket.push(annotation);
    else map.set(page, [annotation]);
  }
  return Array.from(map.keys())
    .sort((a, b) => a - b)
    .map((page) => ({
      key: `page-${page}`,
      label: `第 ${page} 页`,
      annotations: map.get(page) ?? [],
    }));
}

function colorBuckets(annotations: PdfAnnotation[]): GroupBucket[] {
  const map = new Map<AnnotationColor, PdfAnnotation[]>();
  for (const annotation of annotations) {
    const color: AnnotationColor = COLOR_ORDER.includes(annotation.color) ? annotation.color : 'yellow';
    const bucket = map.get(color);
    if (bucket) bucket.push(annotation);
    else map.set(color, [annotation]);
  }
  // 固定顺序优先，出现未知颜色时补在末尾（保持稳定）
  const ordered = COLOR_ORDER.filter((color) => map.has(color));
  for (const color of map.keys()) if (!ordered.includes(color)) ordered.push(color);

  return ordered.map((color) => ({
    key: `color-${color}`,
    label: `${COLOR_LABELS[color]} (${(map.get(color) ?? []).length})`,
    annotations: map.get(color) ?? [],
  }));
}

function tagBuckets(annotations: PdfAnnotation[]): GroupBucket[] {
  const map = new Map<string, PdfAnnotation[]>();
  const untagged: PdfAnnotation[] = [];

  for (const annotation of annotations) {
    const tags = Array.from(
      new Set(
        (Array.isArray(annotation.tags) ? annotation.tags : [])
          .map((tag) => collapse(tag))
          .filter((tag) => tag.length > 0),
      ),
    );
    if (tags.length === 0) {
      untagged.push(annotation);
      continue;
    }
    for (const tag of tags) {
      const bucket = map.get(tag);
      if (bucket) bucket.push(annotation);
      else map.set(tag, [annotation]);
    }
  }

  const buckets: GroupBucket[] = Array.from(map.keys())
    .sort((a, b) => a.localeCompare(b))
    .map((tag) => ({ key: `tag-${tag}`, label: tag, annotations: map.get(tag) ?? [] }));

  if (untagged.length > 0) {
    buckets.push({ key: 'tag-untagged', label: UNTAGGED_LABEL, annotations: untagged });
  }
  return buckets;
}

function bucketsFor(groupBy: MindMapGroupBy, annotations: PdfAnnotation[]): GroupBucket[] {
  if (groupBy === 'color') return colorBuckets(annotations);
  if (groupBy === 'tag') return tagBuckets(annotations);
  return pageBuckets(annotations);
}

function annotationLeaf(annotation: PdfAnnotation, id: string): MindMapNode {
  return {
    id,
    label: annotationLabel(annotation),
    detail: annotation.comment,
    kind: 'annotation',
    pageNumber: annotation.pageNumber,
    color: annotation.color,
    children: [],
  };
}

function termBranch(glossary: GlossaryEntry[]): MindMapNode {
  const children: MindMapNode[] = glossary.map((entry, index) => ({
    id: `term-${index}`,
    label: collapse(entry.sourceTerm) || '（未命名术语）',
    detail: [collapse(entry.targetTerm), collapse(entry.domain ?? '')]
      .filter((part) => part.length > 0)
      .join(' · '),
    kind: 'term',
    children: [],
  }));

  return {
    id: 'group-terms',
    label: '术语表',
    detail: `${children.length} 条术语`,
    kind: 'term',
    children,
  };
}

/**
 * 构建思维导图数据树。
 *
 * @param params.docTitle     文档标题（根节点 label）
 * @param params.annotations  批注列表
 * @param params.glossary     术语表（非空时追加「术语表」分支）
 * @param params.groupBy      分组维度：page / color / tag
 */
export function buildMindMapTree(params: {
  docTitle: string;
  annotations: PdfAnnotation[];
  glossary: GlossaryEntry[];
  groupBy: MindMapGroupBy;
}): MindMapNode {
  const docTitle = collapse(params?.docTitle) || '未命名文档';
  const annotations = normalizeAnnotations(params?.annotations ?? []);
  const glossary = (Array.isArray(params?.glossary) ? params.glossary : []).filter(
    (entry): entry is GlossaryEntry => Boolean(entry),
  );
  const groupBy: MindMapGroupBy = params?.groupBy ?? 'page';

  const root: MindMapNode = {
    id: 'root',
    label: docTitle,
    detail: `${annotations.length} 条标注 · ${glossary.length} 条术语`,
    kind: 'root',
    children: [],
  };

  bucketsFor(groupBy, annotations).forEach((bucket, groupIndex) => {
    const group: MindMapNode = {
      id: `group-${groupIndex}`,
      label: bucket.label,
      detail: `${bucket.annotations.length} 条`,
      kind: 'group',
      children: bucket.annotations.map((annotation, annIndex) =>
        annotationLeaf(annotation, `ann-${groupIndex}-${annIndex}`),
      ),
    };
    root.children.push(group);
  });

  if (glossary.length > 0) root.children.push(termBranch(glossary));

  return root;
}

/* -------------------------------------------------------------------------- */
/* Mermaid 导出                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Mermaid label 转义。
 * `#` 必须最先处理，否则后面生成的实体里的 `#` 会被二次转义。
 */
export function escapeMermaidLabel(raw: string): string {
  const text = collapse(raw) || 'untitled';
  return text
    .replace(/;/g, '；')
    .replace(/#/g, '#35;')
    .replace(/"/g, '#quot;')
    .replace(/</g, '#lt;')
    .replace(/>/g, '#gt;')
    .replace(/\[/g, '#91;')
    .replace(/\]/g, '#93;')
    .replace(/\{/g, '#123;')
    .replace(/\}/g, '#125;')
    .replace(/\(/g, '#40;')
    .replace(/\)/g, '#41;');
}

/**
 * 导出 Mermaid `mindmap` 源码。
 */
export function exportMindMapToMermaid(root: MindMapNode): string {
  const lines: string[] = ['mindmap'];
  let counter = 0;

  const walk = (node: MindMapNode, depth: number): void => {
    const id = depth === 0 ? 'root' : `n${counter++}`;
    const indent = '  '.repeat(depth + 1);
    lines.push(`${indent}${id}["${escapeMermaidLabel(node.label)}"]`);
    for (const child of node.children ?? []) walk(child, depth + 1);
  };

  walk(root, 0);
  return `${lines.join('\n')}\n`;
}

/* -------------------------------------------------------------------------- */
/* SVG 导出                                                                     */
/* -------------------------------------------------------------------------- */

const SVG_NODE_HEIGHT = 36;
const SVG_ROW_GAP = 12;
const SVG_LEVEL_GAP = 72;
const SVG_PADDING = 28;
const SVG_FONT_SIZE = 13;

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 不同层级用不同列宽：根最宽，叶子略宽于分组 */
function depthWidth(depth: number): number {
  if (depth === 0) return 220;
  if (depth === 1) return 180;
  return 236;
}

/** 按像素预算截断文本（CJK 全宽，拉丁半宽） */
function fitText(raw: string, maxWidth: number, fontSize = SVG_FONT_SIZE): string {
  const text = collapse(raw) || 'untitled';
  let out = '';
  let width = 0;
  for (const char of text) {
    const charWidth = /[\u2e80-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(char) ? fontSize : fontSize * 0.56;
    if (width + charWidth > maxWidth) return `${out.trimEnd()}…`;
    out += char;
    width += charWidth;
  }
  return out;
}

interface PlacedNode {
  node: MindMapNode;
  depth: number;
  x: number;
  y: number;
  width: number;
  height: number;
  parent: PlacedNode | null;
}

interface LayoutResult {
  placed: PlacedNode[];
  width: number;
  height: number;
}

function layoutTree(root: MindMapNode): LayoutResult {
  const offsets: number[] = [0];
  const offsetFor = (depth: number): number => {
    while (offsets.length <= depth) {
      const previous = offsets.length - 1;
      offsets.push(offsets[previous] + depthWidth(previous) + SVG_LEVEL_GAP);
    }
    return offsets[depth];
  };

  const placed: PlacedNode[] = [];
  let cursorY = SVG_PADDING;
  let maxRight = 0;

  const visit = (node: MindMapNode, depth: number, parent: PlacedNode | null): PlacedNode => {
    const self: PlacedNode = {
      node,
      depth,
      x: SVG_PADDING + offsetFor(depth),
      y: 0,
      width: depthWidth(depth),
      height: SVG_NODE_HEIGHT,
      parent,
    };

    const children = (node.children ?? []).map((child) => visit(child, depth + 1, self));
    if (children.length === 0) {
      self.y = cursorY;
      cursorY += SVG_NODE_HEIGHT + SVG_ROW_GAP;
    } else {
      self.y = (children[0].y + children[children.length - 1].y) / 2;
    }

    maxRight = Math.max(maxRight, self.x + self.width);
    placed.push(self);
    return self;
  };

  visit(root, 0, null);

  return {
    placed,
    width: Math.ceil(maxRight + SVG_PADDING),
    height: Math.ceil(cursorY - SVG_ROW_GAP + SVG_PADDING),
  };
}

interface NodeStyle {
  fill: string;
  stroke: string;
  text: string;
  /** 填充透明度（0..1） */
  fillOpacity: number;
  /** 左侧色条宽度；0 表示不画 */
  accent: number;
}

function styleFor(placed: PlacedNode): NodeStyle {
  const { node } = placed;
  if (node.kind === 'root') {
    return { fill: '#1f2a44', stroke: '#1f2a44', text: '#ffffff', fillOpacity: 1, accent: 0 };
  }
  if (node.kind === 'group') {
    return { fill: '#eef2f9', stroke: '#c6d2e3', text: '#243043', fillOpacity: 1, accent: 0 };
  }
  if (node.kind === 'term') {
    return { fill: '#e6f6f2', stroke: '#6fb8a6', text: '#14513f', fillOpacity: 1, accent: 4 };
  }
  const hex = MINDMAP_COLOR_HEX[node.color ?? 'yellow'] ?? MINDMAP_COLOR_HEX.yellow;
  return { fill: hex, stroke: hex, text: '#1f2a44', fillOpacity: 0.18, accent: 4 };
}

function buildEdge(parent: PlacedNode, child: PlacedNode): string {
  const x1 = parent.x + parent.width;
  const y1 = parent.y + parent.height / 2;
  const x2 = child.x;
  const y2 = child.y + child.height / 2;
  const dx = Math.max(24, (x2 - x1) / 2);
  const stroke = MINDMAP_COLOR_HEX[child.node.color ?? 'yellow'] ?? '#9fb0c9';
  return (
    `    <path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${y1.toFixed(1)}, ` +
    `${(x2 - dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}" ` +
    `fill="none" stroke="${stroke}" stroke-width="1.6" stroke-opacity="0.55" />`
  );
}

function buildNode(placed: PlacedNode): string {
  const style = styleFor(placed);
  const { x, y, width, height, node } = placed;
  const parts: string[] = [];

  parts.push(
    `    <g><title>${escapeXml(`${node.label}${node.detail ? ` — ${node.detail}` : ''}`)}</title>` +
      `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${width}" height="${height}" rx="9" ry="9" ` +
      `fill="${style.fill}" fill-opacity="${style.fillOpacity}" stroke="${style.stroke}" stroke-width="1.2" />`,
  );

  if (style.accent > 0) {
    parts.push(
      `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${style.accent}" height="${height}" rx="2" ry="2" fill="${style.stroke}" />`,
    );
  }

  const textX = x + (style.accent > 0 ? style.accent + 10 : 12);
  const textWidth = width - (textX - x) - 10;
  const label = fitText(node.label, textWidth);
  parts.push(
    `<text x="${textX.toFixed(1)}" y="${(y + height / 2).toFixed(1)}" dominant-baseline="middle" ` +
      `font-size="${SVG_FONT_SIZE}" font-weight="${node.kind === 'root' ? 600 : 500}" fill="${style.text}">` +
      `${escapeXml(label)}</text></g>`,
  );

  return parts.join('');
}

/**
 * 导出独立可用的 SVG（横向树状布局 + 贝塞尔曲线 + 按颜色着色）。
 */
export function exportMindMapToSvg(root: MindMapNode): string {
  const { placed, width, height } = layoutTree(root);

  const edgeLines = placed
    .filter((item) => item.parent !== null)
    .map((item) => buildEdge(item.parent as PlacedNode, item));
  const nodeLines = placed.map((item) => buildNode(item));

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(collapse(root.label) || 'MindMap')}">`,
    `  <title>${escapeXml(collapse(root.label) || 'MindMap')}</title>`,
    `  <desc>VeritasPDF 思维导图 · 由标注与术语表生成</desc>`,
    `  <rect x="0" y="0" width="${width}" height="${height}" fill="#fbfcfe" />`,
    `  <g font-family="Inter, 'Segoe UI', 'Microsoft YaHei', system-ui, sans-serif">`,
    '    <g class="edges">',
    ...edgeLines,
    '    </g>',
    '    <g class="nodes">',
    ...nodeLines,
    '    </g>',
    '  </g>',
    '</svg>',
  ].join('\n');
}
