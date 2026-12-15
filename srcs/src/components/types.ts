/** 共享类型 */
export interface TocEntry {
  readingPart?: "overview" | "code";
  depth: number;
  slug: string;
  text: string;
  parent?: string | null;
  /** 结构化标题字段；普通 Markdown 标题不设置。 */
  number?: string;
  symbols?: string[];
  primarySymbol?: string;
  secondarySymbols?: string[];
  files?: string[];
  lines?: string[];
  /** 源文件与行范围的关联；目录折叠时用于按文件汇总而不串线。 */
  locations?: { file: string; lines: string[] }[];
  topic?: string;
  summary?: string;
}

export interface ChapterEntry {
  /** 输出文件名（不含 .html） */
  slug: string;
  /** 两位章号，如 "08"；索引页为 null */
  num: string | null;
  title: string;
}
