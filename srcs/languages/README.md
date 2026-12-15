# Custom code grammars

These TextMate-compatible grammar objects are registered in
`scripts/code-language-registry.mjs` and are used only at build time.

- `promql`: lexical rules follow the PromQL grammar from
  `prometheus-community/vscode-promql` (Apache-2.0), pinned for this implementation
  to repository commit `0c64ce11e2325406cda5f5a6965c855ff203bf65` as reviewed on 2026-09-30, plus the Prometheus
  query-language specification.
- `clickhouse`: keyword and comment rules follow the ClickHouse SQL syntax
  reference (Apache-2.0 documentation/source). In particular `--`, `#!`, `#`,
  `//` and nested block comments are recognized.
- `prometheus-exposition` and `openmetrics`: lexical rules follow the
  Prometheus text exposition and OpenMetrics specifications. `HELP`, `TYPE`,
  `UNIT`, and `EOF` are protocol metadata, not removable documentation comments.
- `dns-zone`: record/directive rules follow RFC 1035 zone-file syntax.
- `dockerignore`: pattern/comment rules follow Docker's `.dockerignore`
  documentation (Apache-2.0 documentation/source).

The implementations in the registry are original compact grammar definitions;
no third-party grammar file is redistributed.
