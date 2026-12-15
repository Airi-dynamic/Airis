# 从原始源码构建本机语言工具

本目录从固定原始源码生成 clangd、libclang、Go 服务、GNU Make 及索引所需的依赖。归档名称、完整摘要、工具版本、补丁和配置参数由各入口校验；运行结果写入 `.cache/toolchains/`。工具构建与导航索引准入分别验证，构建脚本不修改 `symbols.lock.json`。

在仓库根目录执行以下命令。需要项目指定的 Node、Python，以及各配方要求的 C/C++ 编译器、CMake、Ninja、Git 或 tar。LLVM、Go 和 Make 的入口会获取固定原始归档，Go 引导 SDK 也由固定版本配方恢复。原始输入缓存在 `.cache/native-sources/`。

## clangd 与 libclang

clangd 使用 LLVM 提交 `888437e1b60011b8a375dd30928ec925b448da57`，libclang 使用 `6009708b4367171ccdbf4b5905cb6a803753fe18`。入口先下载完整上游归档，按既有配方筛选并核对摘要；已有原始归档也可以手动筛选：

```sh
python3 srcs/toolchains/clangd17-local/export-source.py /path/to/upstream.tar.gz > llvm-888437e1-build-source.tar.gz
python3 srcs/toolchains/clangd17-local/export-source.py --lexical /path/to/upstream.tar.gz > llvm-6009708b-build-source.tar.gz
```

筛选先验证整个归档，再导出必要的原始文件。正常构建无需先手动运行筛选：

```sh
node srcs/toolchains/clangd17-local/build.mjs
node srcs/toolchains/clangd17-local/build.mjs --resume
node srcs/toolchains/clangd17-local/build-lexical.mjs
```

clangd 构建依次应用 `clangd17-deterministic-ties`、`clangd17-reader-callsite-safety`（已包含 reader-safety）和 `clangd17-frozen`，写入 `.cache/toolchains/clangd17-frozen-2/`。构建同时运行稳定性场景及上游负对照，核对源码、资源头文件与可执行文件摘要。`--resume` 验证现有源码及补丁后复用中间对象。

冻结项目采集器在新采集时优先使用本机已完成的这份构建。它只为同步查询开启 `--frozen-session`。一个进程一次只打开一个主文件。只查询部分范围时，同一主文件新发现的范围可以接着使用当前前台。切换文件前关闭前台，清空调度器、动态索引和位置结果。编译数据库和后台索引只在这次项目采集中保留，标准库符号按编译参数与头文件搜索位置复用。原有可用安装和显式指定的 `AIRI_DOCS_INDEX_INSTALLATION` 仍可使用。第一版冻结服务保留进程内复用，更早的服务继续逐文件启动。

在第二版冻结服务中，同一次采集的同步查询进程可共用标准库符号。采集器创建专属临时目录，clangd 用合成翻译单元的完整 cc1 参数和标准库搜索路径区分各组。相同组以进程间文件锁协调，读取 clangd 自己的 RIFF 格式，保留标准库来源。当前头文件的索引仍在每个前台单独覆盖。锁超时或文件无法读取时照常构建。所有查询进程退出后移除临时目录。

使用锁定的 Linux Bazel 6.1.1 生成编译数据库时，源码快照仍各自使用独立输出目录。依赖归档用复制模式读取，避免挂载边界阻止硬链接后重复下载。在项目没有自行配置磁盘缓存、远端缓存、远端执行、动作策略或导入其他配置时，Bazel 可以按自己的动作键复用 C++ 编译、归档和链接结果。目录位于符号缓存的 `clangd-build/bazel-actions/`，按项目、平台、Bazel 与 SDK 输入隔离。跨快照复用会占用额外磁盘空间。

Thrift 等外部构建仍在当前输出目录执行。恢复整个目录会把指向真实源码的头文件链接变成副本，影响定义路径。生成新数据库时仍执行 aquery、头文件预检和编译输入核验。已有完整数据库通过原有核验时无需启动 Bazel。

若站点登记了整套工具的安装文件，默认沿用其中指定的 clangd。要保留这套 SDK 并优先使用本地构建的 clangd 和冻结快照专用的 gopls，在框架仓执行 `git config --local airi.indexSdk /绝对路径/安装文件.json`。选择其他安装文件时不生效。执行 `git config --local --unset airi.indexSdk` 可恢复默认选择。切换不会强制丢弃已有的完整索引。

libclang 及其 Python 绑定各有独立摘要。索引配置通过 `directory`、`librarySha256`、`bindingsSha256` 和 `toolVersion` 绑定它们；运行前后均校验文件身份。Linux 和 macOS 分别从本机编译所得的 ELF 或 Mach-O 库装配相同的阅读器目录结构。

## 原生头文件与 Go 生成源码

`rebuild-headers.mjs` 从原始 bRPC、protobuf、braft、gflags、gperftools、MariaDB 归档恢复头文件，并逐项比较既有生成清单。原始归档、文件摘要和依赖分组由站点的 `config/native-sdk-sources.json` 提供。以下命令在已登记站点的装配目录中运行。可在框架根目录用 `python3 srcs/ops/registered_site.py sync` 同步并查看该目录。

`sources` 按依赖名记录 `name`、`url` 和 `sha256`。`groups` 中的 `base`、`extra`、`headers` 和 `public` 列出各阶段使用的依赖。`installation.installedHeaders` 记录头文件清单的相对路径 `path` 及 `sha256`，仅与项目声明一致时才启用这套 CMake SDK。`installation.connectorInstallPrefix` 提供生成头文件所需的逻辑安装路径。`installation.versionHeader` 记录版本头文件的 `sha256` 及备用来源 `archive` 的 `path` 和 `sha256`。Go 生成器可以显式传入项目 ID，省略时读取 `installation.generatedGoProject`。

```sh
node srcs/toolchains/clangd17-local/rebuild-headers.mjs
node srcs/toolchains/clangd17-local/restore-generated-go.mjs <project-id>
```

Go 生成源码依赖已重建的 protoc、原始 Git 快照和 protobuf include。入口从固定模块版本构建生成插件，分别运行两次生成，全部字节一致后写入本机 CAS。头文件的物理位置可由 `AIRI_DOCS_FROZEN_HEADERS` 指定；实际目录和文件不得包含符号链接，内容仍必须匹配原清单。

## Go 服务与 GNU Make

恢复缺失的上游 gopls 或为本站 SDK 选用本机服务时，使用 `gopls-upstream/recipe.json` 和 Go 1.23.4，在 `.cache/toolchains/gopls-snapshot-3/` 生成独立服务。Go 的 `-overlay` 在编译时替换 `internal/cache/check.go` 和 `internal/cache/snapshot.go`，模块缓存保持原样。服务在一次只读采集中保留已经完整检查的包。查询实现时，当前快照按 gopls 原有的包缓存键复用已解码的方法集。当前包键已有效且方法集命中时，直接按原请求位置填入结果，跳过创建检查批次和依赖任务。新快照从空表开始，包句柄仍按原生规则失效。已有的原版服务与带原生汇编支持的版本仍有各自的工具身份。

```sh
node srcs/toolchains/clangd17-local/build-go-service.mjs
node srcs/toolchains/clangd17-local/build-make.mjs
```

Go 服务从 Go 1.23.4 原始源码和固定 gopls 模块构建；入口先恢复带官方摘要的 Go 1.23.4 引导 SDK。模块下载尊重 `GOPROXY`，默认沿用项目的 goproxy.cn 通道并回落到官方代理，保留校验数据库与模块摘要。Make 提供者使用 GNU Make 4.1 的固定运行契约，绑定实际命令路径及摘要；项目自身的 Make 操作入口不依赖这个索引专用版本。

## C++ 分析依赖

```sh
node srcs/toolchains/clangd17-local/build-analysis-deps.mjs
node srcs/toolchains/clangd17-local/extend-analysis-deps.mjs
node srcs/toolchains/clangd17-local/rebuild-public-sdk-headers.mjs
```

基础构建生成 gflags、glog、protobuf、snappy、leveldb、RocksDB、fmt、bRPC、braft、zlib、OpenSSL 和 libuuid。扩展构建在同一生产者锁内验证基础清单，再构建 prometheus-cpp、cpptoml、ISA-L、gperftools 和 GoogleTest。构建工具安装到独立前缀，不混入 C++ 读者输入。

SDK 头文件入口使用原始 MySQL Connector/C++ 与 Boost 源码。`export-boost-headers.py` 可在校验官方完整归档后导出头文件子集和许可证。项目 CMake 使用真实安装的 protoc 及相邻标准 `.proto`，并显式绑定依赖前缀。

所有入口记录原始来源、冻结执行配方和输出声明。主机内存租约控制并发；取消时等待子进程退出，再释放租约。索引生产与检查通过 `make symbols ACTION=index|check|plan|update` 执行，范围显式使用 `PROJECTS`。
