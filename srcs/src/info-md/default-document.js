/**
 * First-run document and executable feature fixture. Keep it useful as a real
 * document while exercising every user-facing Markdown extension at least once.
 */
export const DEFAULT_MARKDOWN = `---
title: INFO Markdown 全功能样例
info:
  theme: info
  space: INF
  tableWidth: 100%
  columnWidths: [22%, 28%, 25%, 25%]
  breaks: false
  allowHtml: false
  mermaid:
    enabled: true
    theme: neutral
    background: "#ffffff"
    scale: 2
    maxWidth: 1200
---

# INFO Markdown 全功能样例

这份初始文档既是可编辑模板，也是功能检查页。它覆盖 **粗体**、*斜体*、~~删除线~~、\`inline code\`、[外部链接](https://example.org/docs) 与自动链接 https://example.org 。

[TOC]

## 信息块与引用

> [!NOTE]
> NOTE 适合补充背景和前置条件。

> [!TIP]
> TIP 适合给出更高效的操作方式。

> [!WARNING]
> WARNING 用于可恢复但需要注意的风险。

> [!IMPORTANT]
> IMPORTANT 强调不能遗漏的结论。

> [!CAUTION]
> CAUTION 用于可能造成损失的操作。

> 普通引用会转换为带主题颜色的 INFO panel。

## 链接、列表与任务

- 站内页面：[[总体设计]]
- 指定空间与标题：[[OPS:发布流程|OPS 发布流程]]
- 嵌套列表
  - 二级条目
    - 三级条目

3. 可保留起始序号的有序列表
4. 第二项

- [x] 已完成的检查项
- [ ] 等待处理的检查项

## 表格

| 字段 | 用途 | 对齐 | 状态 |
| :--- | :--- | ---: | :---: |
| \`service\` | 服务名称 | right | **ready** |
| \`owner\` | 负责人 | right | *pending* |

## 图表与代码

\`\`\`mermaid
flowchart LR
  A[Markdown] --> B{编译}
  B -->|成功| C[INFO storage HTML]
  B -->|失败| D[诊断信息]
\`\`\`

\`\`\`typescript compile.ts
type Result = { ok: boolean; html: string };

export function compile(source: string): Result {
  return { ok: source.length > 0, html: source };
}
\`\`\`

## 图片、换行与脚注

![需要在 INFO 中上传的附件](architecture-overview.png "架构概览")

这一行末尾有两个空格，  
因此会生成显式换行；普通换行是否转为 \`<br/>\` 由 \`info.breaks\` 决定。

脚注引用用于补充不宜打断正文的信息[^storage]。

[^storage]: storage format 是 INFO 接受的一种页面源码格式。

---

### 三级标题

#### 四级标题

##### 五级标题

###### 六级标题

原始 HTML 默认按文本处理：<mark>只有启用 allowHtml 才会作为标签输出</mark>。
`;
