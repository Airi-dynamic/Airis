# Airis

Airis 是一个静态博客框架。用 Markdown 写文章，篇幅再长也不用分页。页面左边是目录，右边是一幅可以拖动的全文缩略图。

[Airi 的博客](https://www.airi-dynamic.top/) · [长文示例《通用计算机硬件前置知识》](https://www.airi-dynamic.top/blog.html?post=computer-arch-note) · [示例博客录屏](https://raw.githubusercontent.com/Airi-dynamic/Airis/main/media/reading.mp4)

## 缘起

Airis 最早用来读数据库源码的配套文档。Airi 在[第一篇博客](https://www.airi-dynamic.top/blog.html?post=first-post)里提到，刚开始实习时，想借助 AI 维护一套能逐行解释代码的文档。这套文档用 Markdown 写，光是文本就有几十万行。

以异步读文件为例。发起请求只用了一行代码，但要弄清楚回调在哪个线程上执行、读完之前谁负责管理缓冲区，往往得翻好几个文件。把这些细节写在调用处，原本相邻的两行代码就隔了好几屏。

在 Airis 里，这段解释可以就地展开，读完收起来，两行代码又挨在了一起。篇幅长了，有时只记得某段代码在一张时序图下面，忘了函数名。这时可以从右边的缩略图找到那张图，直接跳过去。

后来搭个人博客时，Airi 沿用了这套阅读器。

## 示例博客

[![在博客里展开文章，从目录跳到代码，再拖动右侧的缩略图翻到下一篇。](media/reading.gif)](https://raw.githubusercontent.com/Airi-dynamic/Airis/main/media/reading.mp4)

[完整录屏](https://raw.githubusercontent.com/Airi-dynamic/Airis/main/media/reading.mp4) · [原尺寸截图](media/reading.png) · [这篇文章的源文件](examples/minimal-blog/posts/saturn/index.md)

录屏里的《天文图记》是仓库自带的示例。四篇文章按年月排在同一页。点开《土星光环旁的地球》，正文就在封面下方展开。接着往下滚动，可以再打开《地出》那篇，前一篇仍然留在原处。

构建时，Airis 会把长文分成小块。读者从目录跳到最后一节，浏览器就先加载那一带的内容，无需等前面几万行都排版完。

每张卡片右下角都有一个分享按钮，展开后，正文末尾还有一个。点击按钮可调出系统分享菜单，浏览器不支持时会复制链接。打开链接就能在博客里读到展开的全文，目录和缩略图也都在。

读到末尾，点分享按钮左边的双上箭头，就能收起这篇文章，回到它的封面。其他已展开的文章会保持打开。

点顶栏的 CLI 进入中文终端，输入 `theme --list` 查看配色。输入 `theme disco` 可以播放 15 秒的彩蛋。按 Esc 或点右上角的“退出 Disco”可以提前结束，终端会恢复原来的配色。

## 在本地跑起来

需要 Git、GNU Make、Python 3 和 C++ 编译器。第一次构建会联网下载依赖，Node.js 版本见 [bootstrap.json](config/bootstrap.json)。构建时要读取 Git 提交记录，所以请用 `git clone` 下载。

```sh
git clone https://github.com/Airi-dynamic/Airis.git
cd Airis
make blog SITE=examples/minimal-site BLOG_CONFIG=examples/minimal-blog/config.json ACTION=preview
```

打开终端显示的网址即可预览。站名在 [config.json](examples/minimal-blog/config.json) 里改，四篇示例文章都在 [posts](examples/minimal-blog/posts) 目录下。

### 写一篇文章

在 `examples/minimal-blog/posts/` 下建一个文件夹，比如 `moon`，在里面新建 `index.md`。

```markdown
---
date: 2026-12-14
category: 天文
---

# 从月球上看地球的盈亏

满月时，阳光照亮了朝向地球的整个月面。此时从月球上望去，地球却几乎全在黑暗中。
```

重新运行预览命令并刷新页面，新文章就会出现在十二月的列表里。

想加封面，放一张 `banner.jpg` 在 `index.md` 旁边即可。也可以在日期下面写 `cover: moon.jpg` 指定文件名。照片裁得不合适，可以参考[《地出》这篇](examples/minimal-blog/posts/earthrise/index.md)里的 `cover-top`。

也可以从草稿开始。沿用上面命令里的 `SITE` 和 `BLOG_CONFIG`，把 `ACTION=preview` 换成 `ACTION=new`，终端会提示你填写文章信息。预览草稿时用 `ACTION=preview DRAFTS=1`。写完用 `ACTION=ready` 转为正式稿。运行 `make help TOPIC=blog` 可查看全部博客操作。

### 发布

```sh
make blog SITE=examples/minimal-site BLOG_CONFIG=examples/minimal-blog/config.json ACTION=build
```

构建结束时，终端会显示「博客静态产物」所在的目录。将这个目录里的文件上传到静态托管服务即可。[Airi 的博客](https://www.airi-dynamic.top/)同时部署在 GitHub Pages 和 Cloudflare Pages。

如果已在自己的博客配置中设置发布目标，可用 `ACTION=publish` 直接发布正式稿。加上 `BLOG_TARGET=all` 会把同一次构建的产物发到全部已配置的入口。加上 `DRY_RUN=1` 可以先核对发布目标和本地产物。

示例文章的分享地址是 `read/moon.html`，其中的 `moon` 取自文件夹名。以后改标题、改日期，都不影响已经发出去的链接。即使读者禁用了 JavaScript，这个地址也能打开全文。

如果准备长期用，建议把自己的文章和配图放到另一个 Git 仓库里，更新框架时方便些。具体做法见[独立建站指南](examples/README.md)。

## 技术文档

Airis 的开发文档也用这套阅读器。下图截自介绍页内搜索的一节。点击一条搜索结果后，阅读器要先找到对应的章节，展开折叠的部分，再滚动到命中的段落。图中可以看到这几个步骤分别由哪些函数完成。

![一条搜索结果从编译到显示的时序图，左边是目录，右边是全文缩略图。](media/reader.png)

[编译器导读](srcs/README.md)里有对应的源码入口。想试着写一篇，可以从仓库里的[示例文档](examples/minimal-site/docs/guide/01-静态文档站.md)开始。

```sh
make build SITE=examples/minimal-site SCOPE=all PREVIEW=1
```

## 作者与许可

Airis 由 [Airi](https://github.com/Airi-dynamic) 开发，采用 [MIT 许可](LICENSE)。第三方代码、字体、模型和示例照片的出处与许可见[第三方说明](THIRD_PARTY_NOTICES.md)。

页面默认显示 **Airis by Airi**。想隐藏署名，在博客的 `config.json` 或文档站的 `project.yaml` 里把 `site.showCredit` 设为 `false`，重新构建即可。
