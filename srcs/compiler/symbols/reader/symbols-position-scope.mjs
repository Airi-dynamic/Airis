import ts from "typescript";
import path from "node:path";
import { keyOf } from "../../storage/content-identity.mjs";
import { SemanticScope, mergeRanges, isTestSource } from "../symbols-scope.mjs";

export const TYPESCRIPT_INDIRECT_SIGNATURE_BOUNDARY = "indirect-dependency-signature-implementation";
export const TYPESCRIPT_REFERENCE_DELIVERY_BOUNDARY = "reference-does-not-admit-new-dependency-source";
export const TYPESCRIPT_EXTERNAL_REFERENCE_QUERY_BOUNDARY = "external-symbol-global-references";
export const TYPESCRIPT_INDIRECT_SIGNATURE_RECURSION_BOUNDARY = "indirect-dependency-signature-recursion";
export function allowTypeScriptReferenceDelivery({ relation, ownerDepth, delivered }) {
  return relation !== "references" || ownerDepth === 0 || delivered;
}
export function allowTypeScriptGlobalReferenceQuery(declarationDepths) {
  return declarationDepths.some((depth) => depth === 0);
}
export function allowTypeScriptImplementationEnumeration({ full, ownerDepth, contexts, offset }) {
  return (
    full ||
    ownerDepth === 0 ||
    contexts.some(
      (context) =>
        !context.signatureOnly && context.ranges.some(([start, end]) => start <= offset && offset < end),
    )
  );
}
export const allowTypeScriptAssociatedContextExpansion = allowTypeScriptImplementationEnumeration;

/** AST supplies candidates/extents; the language service supplies every semantic answer. */
export async function collectTypeScriptScope({
  sources,
  files,
  dependencies,
  service,
  checker,
  seeds,
  configuration,
  frozenSnapshot,
  backend = `tsserver/${ts.version}/1`,
  toolDigest,
  finishFile,
}) {
  const snapshot = {
    ...(frozenSnapshot ?? { project: "typescript-reader", revision: "local", repositories: [] }),
    files: { ...frozenSnapshot?.files },
  };
  const policy = structuredClone(configuration ?? {});
  const libraryFiles = [];
  for (const [name, file] of Object.entries(files)) {
    if (snapshot.files[name] && snapshot.files[name].hash !== file.hash)
      throw Error(`TypeScript frozen source changed: ${name}`);
    snapshot.files[name] ??= {
      hash: file.hash,
      bytes: Buffer.byteLength(file.text),
      language: file.language,
    };
    if (name.startsWith("@dependencies/") && file.origin?.kind === "typescript-standard-library")
      libraryFiles.push(name);
  }
  if (libraryFiles.length) {
    const id = `typescript-stdlib@${ts.version}`;
    policy.owners = [
      ...(policy.owners ?? []),
      {
        id,
        revision: keyOf(libraryFiles.map((name) => [name, files[name].hash])),
        prefixes: libraryFiles,
        dependencies: [],
      },
    ];
    policy.directDependencies = [...(policy.directDependencies ?? []), id];
  }
  const scope = new SemanticScope(snapshot, policy.seeds ?? seeds, policy);
  const activeRanges = new Map(),
    deferredTargets = new Map();
  const expands = (name, offset) =>
    scope.seeds.has(name) ||
    (activeRanges.get(name) ?? []).some(([start, end]) => start <= offset && offset < end);
  const activate = (name, ranges) => {
    activeRanges.set(name, mergeRanges([...(activeRanges.get(name) ?? []), ...ranges]));
    const deferred = deferredTargets.get(name);
    if (!deferred) return;
    for (const [key, edge] of deferred)
      if (expands(name, edge.offset)) {
        deferred.delete(key);
        scope.target(edge.location, edge.relation, edge.from);
      }
  };
  const deferTarget = (location, relation, from, offset) => {
    if (!scope.admit(location.file, relation, from)) return false;
    const deferred = deferredTargets.get(from) ?? new Map();
    deferred.set(`${offset}:${relation}:${location.file}:${location.start}:${location.end}`, {
      location,
      relation,
      from,
      offset,
    });
    deferredTargets.set(from, deferred);
    return true;
  };
  const byName = new Map([...sources.values()].map((item) => [item.name, item]));
  const symbols = new Map(),
    occurrences = [],
    hovers = [];
  const span = (item, start, end) => {
    const a = item.source.getLineAndCharacterOfPosition(start),
      b = item.source.getLineAndCharacterOfPosition(end);
    return {
      file: item.name,
      start: item.bom + item.positions.offset(a.line, a.character),
      end: item.bom + item.positions.offset(b.line, b.character),
    };
  };
  const location = (raw, relation, from) => {
    const item = sources.get(path.resolve(raw.fileName));
    if (!item) {
      scope.boundaries.set(`${from}:${relation}:${raw.fileName}`, {
        from,
        relation,
        file: raw.fileName,
        reason: "unfrozen-source",
      });
      return null;
    }
    const target = span(item, raw.textSpan.start, raw.textSpan.start + raw.textSpan.length);
    if (
      !allowTypeScriptReferenceDelivery({
        relation,
        ownerDepth: scope.ownership.ownerOf(target.file).depth,
        delivered: scope.delivered.has(target.file),
      })
    ) {
      scope.boundaries.set(`${from}\0${relation}\0${target.file}`, {
        from,
        relation,
        file: target.file,
        reason: TYPESCRIPT_REFERENCE_DELIVERY_BOUNDARY,
      });
      return null;
    }
    return scope.admit(target.file, relation, from) ? target : null;
  };
  const declaration = (node) =>
    ts.isFunctionLike(node) ||
    ts.isClassLike(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isVariableDeclaration(node) ||
    ts.isImportDeclaration(node) ||
    ts.isPropertyDeclaration(node);
  const syntax = new Map();
  function analyze(item) {
    if (syntax.has(item.name)) return syntax.get(item.name);
    const candidates = [],
      declarations = [];
    const visit = (node) => {
      const range = span(item, node.getStart(item.source), node.getEnd());
      if (declaration(node)) declarations.push({ node, ...range });
      if (
        ts.isIdentifier(node) ||
        ts.isPrivateIdentifier(node) ||
        ts.isStringLiteralLike(node) ||
        ts.isNumericLiteral(node) ||
        node.kind === ts.SyntaxKind.TrueKeyword ||
        node.kind === ts.SyntaxKind.FalseKeyword
      )
        candidates.push({ node, ...range });
      ts.forEachChild(node, visit);
    };
    visit(item.source);
    const result = { candidates: candidates.sort((a, b) => a.start - b.start), declarations };
    syntax.set(item.name, result);
    return result;
  }
  let task;
  try {
    while ((task = scope.next())) {
      const item = byName.get(task.name);
      if (!item) throw Error(`TypeScript omitted scheduled file: ${task.name}`);
      const ast = analyze(item);
      const contexts = task.full
        ? [{ ranges: [[0, Buffer.byteLength(files[task.name].text)]], signatureOnly: false }]
        : task.targets.map((target) => {
            const enclosing = ast.declarations
              .filter((node) => node.start <= target.start && target.start < node.end)
              .sort((a, b) => a.end - a.start - (b.end - b.start));
            const selected = enclosing.find(({ node }) => ts.isFunctionLike(node)) ?? enclosing[0];
            if (!selected)
              return {
                ranges: [[target.start, Math.max(target.end, target.start + 1)]],
                signatureOnly: false,
              };
            let result = [[selected.start, selected.end]];
            const signatureOnly = ts.isClassLike(selected.node) || ts.isInterfaceDeclaration(selected.node);
            if (signatureOnly) {
              for (const member of selected.node.members)
                if (ts.isFunctionLike(member) && member.body) {
                  const body = span(item, member.body.getStart(item.source), member.body.getEnd());
                  result = result.flatMap(([a, b]) =>
                    body.end <= a || body.start >= b
                      ? [[a, b]]
                      : [
                          [a, body.start],
                          [body.end, b],
                        ].filter(([x, y]) => y > x),
                  );
                }
            }
            return { ranges: result, signatureOnly };
          });
      const ranges = mergeRanges(contexts.flatMap((context) => context.ranges));
      scope.cover(task.name, ranges);
      activate(
        task.name,
        contexts.filter((context) => !context.signatureOnly).flatMap((context) => context.ranges),
      );
      for (const token of ast.candidates) {
        if (
          !ranges.some(([a, b]) => a <= token.start && token.start < b) ||
          !scope.candidate(task.name, token.start)
        )
          continue;
        const allowImplementations = allowTypeScriptAssociatedContextExpansion({
          full: task.full,
          ownerDepth: scope.ownership.ownerOf(task.name).depth,
          contexts,
          offset: token.start,
        });
        const absolute = item.source.fileName,
          offset = token.node.getStart(item.source);
        const query = (method) => {
          scope.charge("requests", 1, task.name);
          return service[method](absolute, offset);
        };
        const info = await query("getQuickInfoAtPosition");
        const signature = ts.displayPartsToString(info?.displayParts),
          documentation = ts.displayPartsToString(info?.documentation);
        const markdown = [
          signature && `\`\`\`${files[task.name].language}\n${signature}\n\`\`\``,
          documentation,
          ...(info?.tags ?? []).map((tag) => `**@${tag.name}** ${ts.displayPartsToString(tag.text)}`.trim()),
        ]
          .filter(Boolean)
          .join("\n\n");
        const hover = {
          ...(info
            ? span(item, info.textSpan.start, info.textSpan.start + info.textSpan.length)
            : { file: token.file, start: token.start, end: token.end }),
          queryOffset: token.start,
          context: scope.identity,
          status: markdown ? "result" : "empty",
          ...(markdown ? { markdown } : {}),
        };
        hovers.push(hover);
        let compilerSymbol = checker?.getSymbolAtLocation(token.node);
        if (compilerSymbol?.flags & ts.SymbolFlags.Alias)
          compilerSymbol = checker.getAliasedSymbol(compilerSymbol);
        const symbol = {
          name: compilerSymbol?.getName() ?? token.node.getText(item.source),
          kind: info?.kind ?? "symbol",
          language: files[task.name].language,
          status: "partial",
          query: { file: token.file, start: token.start, end: token.end },
          declarations: [],
          capabilities: { declarations: "unsupported" },
          relationStatus: { declarations: "unsupported" },
        };
        for (const [relation, method] of [
          ["definitions", "getDefinitionAtPosition"],
          ["typeDefinitions", "getTypeDefinitionAtPosition"],
          ["implementations", "getImplementationAtPosition"],
          ["references", "getReferencesAtPosition"],
        ]) {
          if (relation === "implementations" && !allowImplementations) {
            symbol[relation] = [];
            symbol.capabilities[relation] = "available";
            symbol.relationStatus[relation] = "out-of-scope";
            scope.boundaries.set(`${task.name}\0${relation}\0${TYPESCRIPT_INDIRECT_SIGNATURE_BOUNDARY}`, {
              from: task.name,
              relation,
              file: task.name,
              reason: TYPESCRIPT_INDIRECT_SIGNATURE_BOUNDARY,
            });
            continue;
          }
          const declared = [...(symbol.definitions ?? []), ...(symbol.declarations ?? [])];
          if (
            relation === "references" &&
            !allowTypeScriptGlobalReferenceQuery(
              declared.map((target) => scope.ownership.ownerOf(target.file).depth),
            )
          ) {
            symbol[relation] = [];
            symbol.capabilities[relation] = "available";
            symbol.relationStatus[relation] = "out-of-scope";
            scope.boundaries.set(
              `${task.name}\0${relation}\0${TYPESCRIPT_EXTERNAL_REFERENCE_QUERY_BOUNDARY}`,
              {
                from: task.name,
                relation,
                file: task.name,
                reason: TYPESCRIPT_EXTERNAL_REFERENCE_QUERY_BOUNDARY,
              },
            );
            continue;
          }
          let raw;
          try {
            raw = (await query(method)) ?? [];
          } catch (error) {
            const message = error.response?.message?.split("\n", 1)[0];
            if (relation !== "implementations" || !message?.startsWith("Error processing request."))
              throw error;
            // tsserver reports an error on the implementation RPC for some
            // JavaScript positions. Keep the other proven relations at this token.
            symbol[relation] = [];
            symbol.capabilities[relation] = "available";
            symbol.relationStatus[relation] = "failed";
            (symbol.relationErrors ??= {})[relation] = {
              reason: "static-language-service-query-failed",
              message,
            };
            continue;
          }
          if (relation === "definitions" && raw.length === 1 && !compilerSymbol) {
            const definition = raw[0],
              source = sources.get(path.resolve(definition.fileName));
            if (source && definition.textSpan) {
              const spelling = source.source.text.slice(
                definition.textSpan.start,
                definition.textSpan.start + definition.textSpan.length,
              );
              // The service-selected declaration supplies identity spelling.
              // Never resolve an alias by a textual search or parser checker.
              if (ts.isIdentifierText(spelling, ts.ScriptTarget.Latest)) symbol.name = spelling;
            }
          }
          symbol[relation] = raw.map((target) => location(target, relation, task.name)).filter(Boolean);
          symbol.capabilities[relation] = "available";
          symbol.relationStatus[relation] = symbol[relation].length
            ? "result"
            : raw.some((target) => !isTestSource(target.fileName))
              ? "out-of-scope"
              : "queried-empty";
        }
        // tsserver has no independent declaration command. A definition in a
        // .d.ts is still a definition result, never fabricated declaration support.
        const ownDeclaration =
          !expands(task.name, token.start) &&
          symbol.definitions.some(
            (target) => target.file === token.file && target.start <= token.start && token.start < target.end,
          );
        for (const relation of ["definitions", "typeDefinitions", "implementations", "references"])
          for (const target of symbol[relation]) {
            if (!allowImplementations && relation !== "references") {
              if (target.file !== task.name)
                scope.boundaries.set(`${task.name}\0${relation}\0${target.file}:${target.start}`, {
                  from: task.name,
                  relation,
                  file: target.file,
                  reason: TYPESCRIPT_INDIRECT_SIGNATURE_RECURSION_BOUNDARY,
                });
              continue;
            }
            const selfType =
              relation === "typeDefinitions" &&
              symbol.definitions.some(
                (declared) =>
                  declared.file === target.file &&
                  declared.start === target.start &&
                  declared.end === target.end,
              );
            if (ownDeclaration && relation !== "references" && (relation !== "typeDefinitions" || selfType))
              deferTarget(target, relation, task.name, token.start);
            else scope.target(target, relation, task.name);
          }
        const declarations = (compilerSymbol?.declarations ?? [])
          .map((node) => {
            const declared = sources.get(path.resolve(node.getSourceFile().fileName));
            const named = node.name ?? node;
            return declared ? span(declared, named.getStart(declared.source), named.getEnd()) : null;
          })
          .filter(Boolean);
        symbol.id = keyOf(
          "typescript-server-scoped-symbol/1",
          backend,
          scope.identity,
          symbol.name,
          declarations.length ? declarations : symbol.definitions.length ? symbol.definitions : symbol.query,
        );
        scope.charge("semanticBytes", Buffer.byteLength(JSON.stringify(hover)), task.name);
        if (
          Object.values(symbol.relationStatus).some(
            (status) => status === "result" || status === "out-of-scope" || status === "failed",
          )
        ) {
          const previous = symbols.get(symbol.id);
          if (previous)
            for (const relation of [
              "definitions",
              "declarations",
              "typeDefinitions",
              "implementations",
              "references",
            ]) {
              symbol[relation] = [
                ...new Map(
                  [...previous[relation], ...symbol[relation]].map((target) => [keyOf(target), target]),
                ).values(),
              ];
              if (symbol[relation].length) {
                symbol.relationStatus[relation] = "result";
                if (symbol.relationErrors) delete symbol.relationErrors[relation];
              } else if (previous.relationStatus[relation] === "failed") {
                symbol.relationStatus[relation] = "failed";
                (symbol.relationErrors ??= {})[relation] = previous.relationErrors[relation];
              } else if (previous.relationStatus[relation] === "out-of-scope")
                symbol.relationStatus[relation] = "out-of-scope";
            }
          const occurrence = { ...symbol.query, symbol: symbol.id, role: "reference" };
          scope.charge(
            "semanticBytes",
            Math.max(
              0,
              Buffer.byteLength(JSON.stringify(symbol)) -
                (previous ? Buffer.byteLength(JSON.stringify(previous)) : 0),
            ) + Buffer.byteLength(JSON.stringify(occurrence)),
            task.name,
          );
          symbols.set(symbol.id, symbol);
          occurrences.push(occurrence);
        }
      }
      await finishFile?.(task.name);
    }
  } finally {
    await service.dispose();
  }
  return {
    version: 1,
    backend,
    toolDigest: keyOf(toolDigest ?? ts.version, scope.identity),
    files: Object.fromEntries(
      [...scope.delivered]
        .sort()
        .map((name) => [name, { ...files[name], semanticScope: scope.metadata(name) }]),
    ),
    compiled: [...scope.ranges.keys()].filter((name) => !name.startsWith("@dependencies/")).sort(),
    symbols: [...symbols.values()],
    occurrences,
    hovers,
    closure: scope.report(),
    dependencies: dependencies.sort(),
    unresolved: 0,
    diagnostics: [],
    capabilities: Object.fromEntries(
      ["typescript", "javascript"].map((language) => [
        language,
        {
          definition: "dynamic",
          declaration: "not-applicable",
          references: "dynamic",
          typeDefinition: "dynamic",
          implementation: "dynamic",
          hover: "dynamic",
        },
      ]),
    ),
  };
}
