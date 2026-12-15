import remarkBlog, { groupBlogPosts } from "./post.mjs";
import { visit } from "unist-util-visit";
import { digest } from "../compiler/storage/content-identity.mjs";
import rehypeSectionFolds from "../plugins/markdown/rehype-section-folds.mjs";

function publishBlogCovers(urls) {
  return (tree) => {
    visit(tree, "element", (node, _index, parent) => {
      if (node.tagName !== "img" || !parent?.properties?.className?.includes("docs-blog-post-cover")) return;
      const encoded = /^data:image\/[a-z+.-]+;base64,(.+)$/iu.exec(node.properties.src);
      if (!encoded) return;
      const cover = urls[digest(Buffer.from(encoded[1], "base64"))];
      if (!cover) return;
      if (cover.url) node.properties.src = cover.url;
      if (cover.inspection) node.properties.dataImageInspection = cover.inspection;
    });
  };
}

function presentBlogHeadings() {
  const group = rehypeSectionFolds();
  return (tree, file) =>
    visit(tree, "element", (node, _index, parent) => {
      const classes = node.properties.className ?? [];
      const number = node.properties.dataOutlineNumber;
      const pinned = classes.includes("docs-blog-pinned");
      if (pinned || classes.includes("docs-blog-year") || classes.includes("docs-blog-month")) {
        node.properties["data-section-number"] = number;
        const { dataBlogArchivePosts: posts, dataBlogArchiveMonths: months } = node.properties;
        delete node.properties.dataBlogArchivePosts;
        delete node.properties.dataBlogArchiveMonths;
        const fields = [["POSTS", posts]];
        if (!pinned) fields.unshift(["TARGET", `/var/log/airi/${number.replace(".", "/")}`]);
        if (months !== undefined) fields.push(["MONTHS", months]);
        node.children = [
          {
            type: "element",
            tagName: "span",
            properties: { className: ["docs-blog-archive-value"] },
            children: node.children,
          },
          {
            type: "element",
            tagName: "span",
            properties: {
              className: ["docs-blog-archive-watermark"],
              ariaHidden: "true",
              dataSearchIgnore: "",
            },
            children: fields.map(([label, value]) => ({
              type: "element",
              tagName: "span",
              properties: {},
              children: [
                {
                  type: "element",
                  tagName: "small",
                  properties: {},
                  children: [{ type: "text", value: label }],
                },
                { type: "text", value: String(value) },
              ],
            })),
          },
        ];
      }
      if (classes.includes("cb-head-title")) {
        node.children = node.children.filter(
          (child) => !child.properties?.className?.includes("cb-type-watermark"),
        );
      }
      if (!classes.includes("docs-blog-post-body")) return;
      // Add the visual number after heading metadata has read the title text.
      visit(node, "element", (heading) => {
        const number = heading.properties.dataOutlineNumber;
        if (!/^h[4-6]$/u.test(heading.tagName) || typeof number !== "string") return;
        if (heading.properties.className?.includes("structured-section")) return;
        heading.properties["data-section-number"] = number;
        heading.children.unshift({
          type: "element",
          tagName: "span",
          properties: { className: ["section-number"], dataSearchIgnore: "" },
          children: [{ type: "text", value: number }],
        });
      });
      const postTitle = parent?.children[0]?.children?.find((child) =>
        child.properties?.className?.includes("docs-blog-post-title"),
      );
      group(node, file, postTitle?.properties.id);
    });
}

export const normalizeAuthorTree = groupBlogPosts;
export const remarkExtensions = [remarkBlog];
export const blogRehypeExtensions = (coverUrls) => [[publishBlogCovers, coverUrls], presentBlogHeadings];
export const restrictIntroImages = true;
