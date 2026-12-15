# 把博客放到自己的仓库里

在 Airis 里跑通[示例博客](../README.md#在本地跑起来)后，找一个单独的 Git 仓库存放自己的文章。下面假设它在 `/path/to/site`。先把 [minimal-site](minimal-site) 目录里的文件复制到这个仓库的根目录，再把 [minimal-blog](minimal-blog) 整个复制进去，改名叫 `blog`。

```text
site/
  assets/
  blog/
    config.json
    posts/
  docs/
  project.yaml
  site-layout.json
  symbols.lock.json
```

在站点仓提交这些文件，再回到 Airis 根目录运行下面的命令。

```sh
make site ACTION=register SITE=/path/to/site
make site
make blog BLOG_CONFIG=/path/to/site/blog/config.json ACTION=preview
```

第一条命令把站点路径写进 Airis 的本地 Git 配置。以后忘了当前用的是哪个站点，运行 `make site` 就能看到路径。想临时跑回示例，在构建命令后加 `SITE=examples/minimal-site` 即可。

## 文章放在哪儿

博客配置里的 `contentDir` 相对于配置文件所在的目录。上面的例子里，`blog/config.json` 写成这样，Airis 就去 `blog/posts/` 找文章。

```json
{
  "contentDir": ".",
  "site": { "title": "天文图记", "showCredit": false }
}
```

`showCredit` 决定目录和独立文章页脚是否显示作者署名。默认开启，链接只在读者点击时访问 GitHub。文档站的同名选项在 `project.yaml` 的 `site` 下。

文章地址用的是目录名。像 `first-note` 这样由小写英文字母、数字和单个连字符组成的名字可以原样用在网址里。用中文命名目录时，Airis 会根据目录名算出一个以 `post-` 开头的短名。直接写 `::: blog` 块时，网址取自块里的 `id`。要让旧链接继续可用，请保留原目录名或显式指定的 ID。

## 站点资源怎么替换

只登记可信的站点。构建时，Airis 按 [site-layout.json](minimal-site/site-layout.json) 的 `files` 表把站点文件放进编译工作区。左边是编译器要读取的路径，右边是文件在站点仓里的位置。例如，想用自己的博客主题，就把下面指向 `theme/blog.json` 的条目加入已有的 `files` 对象。

```json
{
  "config/blog-privacy.json": "policies/blog.json",
  "config/public/blog-profile.json": "theme/blog.json",
  "assets/blog/terminal-cells.woff2": "theme/cells.woff2"
}
```

`config/public/` 里的内容会交给浏览器。博客的社交图标、可选实验、文档站的终端、编辑器主题和地图数据都可以在这里换。文档站的站名、图标路径、发布保留前缀和源码元数据在 `project.yaml` 里设置。

卫星视图默认使用虚构星座。如果有可以分发的 TLE 数据，可参照 [snapshot.py](../srcs/blog/satcom/snapshot.py) 准备快照，映射到 `config/public/orbits.json`。`refreshUrl` 可指向公开的 TLE 数据源。地图实验需要另备许可相容的地图资源。

## 哪些东西留在本地

例如，发布前想检查文章中有没有内网链接，可在上例的 `policies/blog.json` 中写入 `{"privateDomains":["example.org"]}`。发布检查会匹配该域名及其子域。换一份博客配置，同一站点的规则仍然生效。要让注释检查器识别某些固定短语，可把它们写成 JSON 数组，映射到 `config/authoring-phrases.json`。

编译工作区在 `.cache/registered-sites/` 下，运行 `python3 srcs/ops/registered_site.py path` 可查看具体路径。这里有站点原稿和本地配置。对外只发布构建命令最后打印的静态产物目录。

登记站点时可加 `RUNTIME=/path/to/local-runtime.json` 指定本机配置。可用的字段有 `evidence`、`indexInstallation`、`privateGoProxy`、`goPrivate`、`goNoSumDb` 和 `credentialsFile`。相对路径以这份配置文件所在的目录为准。请把本机配置、凭据和私有写作工具放在公开仓库之外。

如果要发布到受 Cloudflare Access 保护的私有源站，在 `AIRI_DOCS_HOST_CONFIG` 指向的主机配置文件中设置 `website.ownerEmail`。它必须和 `website.access` 指向的文件里的 `email` 一致。搭建公开静态博客可以跳过这一步。

## 文档站的源码索引和版本

`audits.coverage.externalSourcePrefixes` 和 `site.externalHeaderPrefixes` 分别声明外部引文和系统头文件的范围，默认都为空。使用原生符号索引时，把项目声明、归档版本和 `config/native-sdk-sources.json` 放在站点仓，详见[原生工具](../srcs/toolchains/clangd17-local/README.md)。

框架版本由 Airis 的 `config/version.yaml` 和 Git 提交决定。站点提交记录了当时用的哪一版文章。运行 `make version` 查看版本，运行 `make version ACTION=sync` 同步已登记站点的发布版本。
