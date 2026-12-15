# 从一篇文档读懂编译器

在仓库根目录运行 `make build SCOPE=all PREVIEW=1` 可以编译随框架提供的示例。
已登记站点时，可以指定一个实际集合，例如 `make build SCOPE=airi/docs`。
沿同一个命令再走一遍，观察哪些步骤可以复用。正文来自站点仓，下面的链接都指向框架源码。

## 改了一篇 Markdown，哪些工作需要重做？

1. **确定本次读到的文件。** 从 [Makefile](../Makefile) 进入
   [站点装配](ops/registered_site.py) 的 `sync_workspace`。它把框架和站点输入放到构建目录。
   [构建命令](../make/build.mk) 通过 [命令服务](compiler/command-service-cli.mjs) 发起请求。
2. **固定本次构建的版本。** 在 [runCommandBuild](compiler/command/command-build.mjs)
   中跟到 [prepareCommandVersion](compiler/command/command-build-version.mjs) 和
   [captureCommandInputs](compiler/command/inputs/command-input-snapshot.mjs)。
   区分工作区里的当前文件与本次请求实际采用的快照。
3. **找到受影响的任务。** 在 [buildProject](compiler/build.mjs) 里跟随集合名和文档名，
   看它们如何关联正文、图片、示例与符号输入。若正文没变却重新生成了页面，再读
   [documentAlgorithmKeys](compiler/document/input/document-algorithm-keys.mjs)，
   分辨是哪段编译实现或配置改变了复用条件。
4. **比较普通构建和开发预览。** [渲染工作线程](compiler/render-worker.mjs) 和
   [开发预览](compiler/development/development-documents.mjs) 都经由
   [bindDocumentAlgorithms 与 documentTaskOptions](compiler/document/document-task-options.mjs)
   取得任务参数。例如两个集合共用一个工作线程，其中一个关闭了符号功能，
   它的正文任务就应使用自己的编译依赖，避免符号实现变化导致无关页面失效。

## 源码里的一个名字如何变成可跳转的符号？

从[集合来源记录](compiler/source/verification/source-collection-checkpoint.mjs)的
`sourceCollectionRecipe` 找到项目，再看[索引预构建](compiler/symbols/acceptance/symbols-prebuild.mjs)。
这里有两个独立的问题。[语义范围](compiler/symbols/symbols-scope.mjs)决定需要收集哪些事实，
[实现指纹](compiler/symbols/symbols-scope-implementation.mjs)记录哪些程序的变化会让旧结果失效。

[查询入口](compiler/symbols/providers/symbols-native.mjs)和
[候选位置解析](compiler/symbols/providers/symbols-language-candidates.mjs)连接到各语言实现。
以“跳转到定义”为例，按要解释的行为选一条路线即可。

| 要追踪的行为 | 从哪里开始读 |
| --- | --- |
| 通用 LSP 查询如何复用已完成的位置 | [项目索引](compiler/symbols/lsp/symbols-lsp-native.mjs) 调用[位置读取器](compiler/symbols/lsp/symbols-lsp-position-reader.mjs)。语言端提供批处理计划时，只对未命中的位置合并独立查询。没有计划时按顺序读取。 |
| Go 如何选择模块和批量查询 | [gopls 工作区](compiler/symbols/go/gopls-workspace.mjs)处理模块、构建视图和导入文件。[goPositionPlan](compiler/symbols/go/gopls-file-batch.mjs)负责查询计划。 |
| C/C++ 如何隔离主文件、复用进程 | 从 [runScopedClangd](compiler/symbols/clangd/symbols-clangd-scoped.mjs) 分别看[主文件会话](compiler/symbols/clangd/symbols-clangd-file-session.mjs)和[客户端调度](compiler/symbols/clangd/clangd-query-scheduling.mjs)。主文件的 AST 和层次查询句柄有自己的生命周期。 |
| TypeScript 如何定位源码 | 从 [tsserver 适配](compiler/symbols/typescript/symbols-tsserver.mjs)看位置转换，再与 [LSP 读取适配](compiler/symbols/lsp/symbols-lsp-cache-identity.mjs)对照。 |

回到 [packNavigation](compiler/symbols/symbols-graph.mjs)，对照[源码](compiler/navigation/navigation-source-assembly.mjs)
和[符号](compiler/navigation/navigation-symbol-assembly.mjs)两类导航数据。若只需要着色或识别注释，
从[语言语法注册](languages/README.md)开始即可。

## 正文、目录和搜索结果在哪里汇合？

- **普通页面**从 [renderDocumentPage](compiler/document/page/document-page-driver.mjs) 进入
  [renderCachedPage](compiler/document/page/page-template.mjs)。跟随
  [storeNativeSearchSeed](compiler/search/seed/native-search-seed-store.mjs) 可以看到页面交给搜索的内容。
- **组合页面**可以从 [Playground 示例](tools/playground/dsl/playground-dsl-page.mjs) 进入
  [renderLogicalDocumentPage](compiler/logical/logical-document-page.mjs)。
  [prepareCompositionPageContent](compiler/document/page/composition-page-content.mjs) 分别写入
  [正文来源](compiler/logical/source/logical-source-writer.mjs)、[目录行](compiler/logical/logical-outline.mjs)
  和[搜索记录](compiler/article/search/composed-search-seed.mjs)。追查标题与搜索落点不一致时，先在这里核对同一段正文的位置。

最后看[浏览器发布内容](compiler/publication/browser-publication.mjs)和
[输出事务](compiler/output/transaction.mjs)的 `commitOutputs`。前者组织读者需要的资源，
后者把本轮输出和构建记录写入目标目录。在浏览器侧，从[搜索数据读取](src/client/search/index/seed-source.ts)
跟到[阅读界面](src/client/reading/)，即可对照页面实际使用的数据与编译结果。
