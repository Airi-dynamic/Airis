# Paladin 文档的 gopls 源码生产者

`recipe.json` 固定 gopls v0.17.1 原始模块、Go 1.23.4 源码和两个补丁的身份。`gopls.patch` 只修改 `definition.go`、`linkname.go`、`implementation.go` 和 `hover.go`；`assembler.patch` 为 Go 的原生汇编器保留原来的来源记录能力。

这两个补丁来自 2026-10-20 的实际生产配方。原始 gopls zip 的 SHA-256 是 `009b9bfed486e1f6d388dc8b8bf8aae88dfa03b7a41643d897f02c69cffe0df0`；生成后的 909 个源码文件对应原 `gopls-native12/build-report.json` 中的目录摘要 `35aefd9c1e74570c4d419fadaf90839f652d8ca0253aeb1e06ac758654f42f1a`。旧配方引用的生产补丁曾在 `34b68619e` 清理工具目录时删除，这里恢复其生产源码变换，不恢复旧探针和测试文件。

在仓库根目录，用本机 Go 1.23.4 编译：

```sh
AIRI_DOCS_GO_ROOT=/path/to/go1.23.4 node srcs/toolchains/gopls-native12/build.mjs
```

不指定 `AIRI_DOCS_GO_ROOT` 时使用 `.cache/toolchains/go1234-local/go`，可由现有 `srcs/toolchains/clangd17-local/build-go-service.mjs` 从原始源码生成。该入口自动获取固定版本的官方引导 SDK 和原始 Go 归档；普通索引准备也能直接获取对应宿主平台的官方 Go SDK 后编译语言服务。

输出在 `.cache/toolchains/gopls-native12/`。构建沿用宿主平台和架构，生成 `gopls`、`native-assembler-facts`、运行时清单及构建报告；文档自身的目标 `GOOS`、`GOARCH` 仍由索引配置决定。构建使用现有的生产者锁、内存租约和取消流程，不修改 `symbols.lock.json` 或接受索引。
