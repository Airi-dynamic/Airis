import { outlineDepthX } from "../outline/outline-track";
import { yieldReaderTask } from "../../virtual/cooperative-yield";
import type { TocSearchScope } from "../../search/results/toc";
export type SectionPresentation = {
  number?: string;
  topic?: string;
  summary?: string;
  primarySymbol?: string;
  secondarySymbols?: string[];
  files?: string[];
};
export type Explanation = {
  root?: string;
  document: string;
  title: string;
  sections: {
    id: string;
    parent?: string | null;
    depth: number;
    headingDepth?: number;
    part?: string;
    title: string;
    presentation?: SectionPresentation;
  }[];
};
export type File = {
  key: string;
  source: string;
  revision: string;
  path: string;
  displayPath: string;
  binding?: object;
  explanations: Explanation[];
};
export type Row = {
  key: string;
  depth: number;
  title: string;
  kind: "folder" | "file" | "section";
  file?: File;
  section?: string;
  sectionDepth?: number;
  readingPart?: string;
  href?: string;
  foreign?: boolean;
  presentation?: SectionPresentation;
  repository?: boolean;
  parentKey?: string;
};
export type Repository = {
  source: string;
  revision: string;
  files: string[];
  index: object;
  semanticIndex: object;
  semanticFiles: string[];
};

export function sourceRowExpandable(row: Row): boolean {
  return row.kind === "folder" || (row.kind === "file" && !row.repository);
}

/** Catalogs contain paths and shared bindings, without duplicating explanation
 * payloads. Files retain the same immutable identity in both projections. */
export function repositoryNavigationFiles(repositories: Repository[], scoped: File[]): File[] {
  const known = new Map(scoped.map((file) => [file.key, file]));
  return repositories.flatMap((repository) => {
    const semantic = new Set(repository.semanticFiles);
    return repository.files.map((path) => {
      const key = JSON.stringify([repository.source, repository.revision, path]);
      return (
        known.get(key) ?? {
          key,
          source: repository.source,
          revision: repository.revision,
          path,
          displayPath: path,
          explanations: [],
          binding: {
            index: semantic.has(path) ? repository.semanticIndex : repository.index,
            location: { file: path, start: 0, end: 0 },
          },
        }
      );
    });
  });
}

/** Source navigation projects immutable files into visible rows, independently of article DOM. */
export class SourceNavigationModule {
  readonly files: File[];
  readonly byKey: Map<string, File>;
  private readonly explanations = new Map<
    string,
    {
      files: File[];
      contexts: {
        explanation: File["explanations"][number];
        section: File["explanations"][number]["sections"][number];
      }[];
    }
  >();
  constructor(
    files: File[],
    private readonly page: string,
  ) {
    this.files = [...files].sort((a, b) => `${a.source}/${a.path}`.localeCompare(`${b.source}/${b.path}`));
    this.byKey = new Map(files.map((file) => [file.key, file]));
    for (const file of files)
      for (const explanation of file.explanations) {
        if (explanation.document !== page) continue;
        for (const section of explanation.sections) {
          const owners = this.explanations.get(section.id) ?? { files: [], contexts: [] };
          if (!owners.files.includes(file)) owners.files.push(file);
          owners.contexts.push({ explanation, section });
          this.explanations.set(section.id, owners);
        }
      }
  }
  filesForSection(id: string): readonly File[] {
    return this.explanations.get(id)?.files ?? [];
  }
  async prepareFilter(
    field: TocSearchScope,
    matches: (text: string) => boolean,
    hasSection: (id: string) => boolean,
    signal: AbortSignal,
  ) {
    type Explanation = File["explanations"][number];
    const states = new Map<Explanation, { all: boolean; selected: Set<string> }>();
    const matchedFiles = new Set<File>();
    const text = (explanation: Explanation, section: Explanation["sections"][number], source = "") => {
      const p = section.presentation;
      return [
        explanation.title,
        section.title,
        p?.number,
        p?.topic,
        p?.summary,
        p?.primarySymbol,
        ...(p?.secondarySymbols ?? []),
        ...(p?.files ?? []),
        source,
      ]
        .filter(Boolean)
        .join(" ");
    };
    const matchesSection = (explanation: Explanation, section: Explanation["sections"][number]) => {
      const p = section.presentation;
      if (field === "all") return matches(text(explanation, section));
      return field.some((selected) => {
        switch (selected) {
          case "title":
            return [section.title, p?.number, p?.topic].some((value) => !!value && matches(value));
          case "file":
            return p?.files?.some(matches) ?? false;
          case "primary":
            return !!p?.primarySymbol && matches(p.primarySymbol);
          case "secondary":
            return (
              p?.secondarySymbols?.some((symbol) => symbol !== p.primarySymbol && matches(symbol)) ?? false
            );
        }
      });
    };
    let started = performance.now();
    const cooperate = async () => {
      if (performance.now() - started >= 4) {
        await yieldReaderTask();
        signal.throwIfAborted();
        started = performance.now();
      }
    };
    for (const file of this.files) {
      signal.throwIfAborted();
      const all =
        field === "all"
          ? matches([file.source, file.revision, file.path, file.displayPath].filter(Boolean).join(" "))
          : field.includes("file") && [file.path, file.displayPath].some(matches);
      if (all) matchedFiles.add(file);
      for (const explanation of file.explanations) {
        const state = { all, selected: new Set<string>() };
        states.set(explanation, state);
        if (!all)
          for (const section of explanation.sections) {
            if (
              (explanation.document !== this.page || !hasSection(section.id)) &&
              matchesSection(explanation, section)
            )
              state.selected.add(section.id);
            await cooperate();
          }
      }
      await cooperate();
    }
    return {
      accept: (id: string, source: string, matched: boolean) => {
        for (const { explanation, section } of this.explanations.get(id)?.contexts ?? []) {
          const state = states.get(explanation)!;
          if (!state.all && (field === "all" ? matches(text(explanation, section, source)) : matched))
            state.selected.add(id);
        }
      },
      finish: async () => {
        const files: File[] = [];
        for (const file of this.files) {
          const explanations: Explanation[] = [];
          for (const explanation of file.explanations) {
            const state = states.get(explanation)!;
            if (state.all) {
              if (explanation.sections.length) explanations.push(explanation);
              continue;
            }
            if (!state.selected.size) continue;
            const visible = new Set<string>(),
              parents: Explanation["sections"] = [];
            for (const section of explanation.sections) {
              while (parents.length && parents.at(-1)!.depth >= section.depth) parents.pop();
              if (state.selected.has(section.id)) {
                visible.add(section.id);
                for (const parent of parents) visible.add(parent.id);
              }
              parents.push(section);
              await cooperate();
            }
            const sections = explanation.sections.filter((section) => visible.has(section.id));
            if (sections.length) explanations.push({ ...explanation, sections });
          }
          if (matchedFiles.has(file) || explanations.length) files.push({ ...file, explanations });
          await cooperate();
        }
        return files;
      },
    };
  }
  rows(isOpen: (key: string) => boolean, files: readonly File[] = this.files): Row[] {
    const rows: Row[] = [];
    const directories = new Set<string>();
    for (const file of files) {
      const segments = [file.source, ...file.path.split("/")];
      let visible = true;
      for (let at = 0; at < segments.length - 1; at++) {
        const key = `dir:${segments.slice(0, at + 1).join("/")}`;
        if (!directories.has(key)) {
          rows.push({ key, depth: at, title: segments[at], kind: "folder" });
          directories.add(key);
        }
        if (!isOpen(key)) {
          visible = false;
          break;
        }
      }
      if (!visible) continue;
      const level = segments.length - 1;
      rows.push({ key: file.key, depth: level, title: segments.at(-1)!, kind: "file", file });
      if (!isOpen(file.key)) continue;
      if (!file.explanations.length)
        rows.push({ key: file.key + ":empty", depth: level + 1, title: "暂无讲解", kind: "section", file });
      for (const explanation of file.explanations) {
        // Each explanation is an independent tree, even when its root has a
        // deeper author heading level than another tree attached to this file.
        const parents: { id: string; depth: number; row: Row }[] = [];
        const emitted = new Map<string, Row>();
        for (const section of explanation.sections) {
          while (parents.length && parents.at(-1)!.depth >= section.depth) parents.pop();
          const parent =
            section.parent !== undefined
              ? section.parent
                ? emitted.get(section.parent)
                : undefined
              : parents.at(-1)?.row;
          const foreign = explanation.document !== this.page;
          const row: Row = {
            key: `${file.key}:${explanation.document}:${explanation.root ?? ""}:${section.id}`,
            parentKey: parent?.key ?? file.key,
            depth: parent ? parent.depth + 1 : level + 1,
            title: `${foreign ? `${explanation.title} · ` : ""}${section.title.replace(/`+/g, "")}`,
            kind: "section",
            file,
            section: section.id,
            sectionDepth: section.headingDepth,
            readingPart: section.part,
            presentation: section.presentation,
            foreign,
            href: `${foreign ? explanation.document : ""}#${section.id}`,
          };
          rows.push(row);
          emitted.set(section.id, row);
          parents.push({ id: section.id, depth: section.depth, row });
        }
      }
    }
    return rows;
  }
}

/** Explanation rails occupy the title column after the Explorer's two slots. */
export const sourceJunctionX = (row: Row) => outlineDepthX(row.depth + 1) + 20;
