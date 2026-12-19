import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { blogNow, blogPostName } from "./compose.mjs";
import { categoryIcons } from "./category-icons.mjs";
import { blogCoverOffsetMax, normalizeBlogCoverOffset, normalizeBlogDate } from "./post.mjs";

const oneLine = (value) => !/[\p{Cc}]/u.test(value);
const consoleIcon = (name) => fileURLToPath(new URL(`./blog-assets/category/${name}.svg`, import.meta.url));

async function previewImage(file, columns = 48, rows = 10) {
  const width = Math.min(columns, Math.max(1, (process.stdout.columns ?? 80) - 4));
  const { data, info } = await sharp(file, { density: 144 })
    .autoOrient()
    .resize({ width, height: rows * 2, fit: "inside" })
    .flatten({ background: "#fff" })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const shades = " .:-=+*#%@";
  for (let y = 0; y < info.height; y += 2) {
    let line = "  ";
    for (let x = 0; x < info.width; x++) {
      const index = y * info.width + x;
      const lower = Math.min(y + 1, info.height - 1) * info.width + x;
      const darkness = 255 - (data[index * info.channels] + data[lower * info.channels]) / 2;
      line += shades[Math.round((darkness * (shades.length - 1)) / 255)];
    }
    console.log(line.trimEnd());
  }
}

async function ask(input, prompt, parse) {
  for (;;) {
    const value = (await input.question(prompt + " > ")).trim();
    try {
      if (!oneLine(value)) throw Error("请输入一行可打印文字。");
      return await parse(value);
    } catch (error) {
      console.log(error.message);
    }
  }
}

function dateOrDefault(value, fallback) {
  if (!value) return fallback;
  const date = normalizeBlogDate(value);
  if (!date) throw Error("请输入有效的北京时间，例如 2026-12-03 10:30:00。");
  return date;
}

async function questions(callback) {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await callback(input);
  } finally {
    input.close();
  }
}

export function draftInput() {
  return questions(async (input) => {
    const title = await ask(input, "标题 · 一行文字，例如 记一次调试 · 回车用未命名草稿", (value) => value);
    const name = await ask(input, "短名 · 文字、数字和连字符，例如 debug-notes · 回车自动生成", (value) => {
      if (value && !blogPostName.test(value.normalize("NFC"))) throw Error("短名格式无效。");
      return value;
    });
    const now = blogNow();
    const date = await ask(input, `日期 · 北京时间，例如 2026-12-03 10:30:00 · 回车用 ${now}`, (value) =>
      dateOrDefault(value, now),
    );
    const summary = await ask(input, "摘要 · 例如 记录一次移动端排查 · 回车取首段，- 不显示", (value) =>
      value === "-" ? null : value || undefined,
    );
    const category = await ask(
      input,
      "分类 · 自由填写，例如 随笔、技术笔记 · 回车留空",
      (value) => value || null,
    );
    const icon = await ask(
      input,
      `分类图标 · ${categoryIcons.join("、")} · 回车用 tag，? 预览`,
      async (value) => {
        if (value === "?") {
          for (const name of categoryIcons) {
            console.log(name);
            await previewImage(consoleIcon(name), 16, 4);
          }
          throw Error("请选择一个图标，或回车用 tag。");
        }
        if (value && !categoryIcons.includes(value)) throw Error("请输入列表中的图标名。");
        return value || null;
      },
    );
    const cover = await ask(
      input,
      "封面 · 本机图片路径，例如 ~/Downloads/banner.png · 回车稍后放入 banner 图片",
      async (value) => {
        if (!value) return null;
        const filename = path.resolve(value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : value);
        const extension = path.extname(filename).toLowerCase();
        if (![".webp", ".avif", ".png", ".jpg", ".jpeg", ".gif", ".svg"].includes(extension))
          throw Error("可选格式为 WebP、AVIF、PNG、JPEG、GIF 或 SVG。");
        if (!(await lstat(filename).catch(() => null))?.isFile()) throw Error("找不到可读的图片文件。");
        const file = await realpath(filename);
        await previewImage(file);
        const keep = await ask(input, "采用这张封面 · y 或 n · 回车采用", (answer) => {
          if (!answer || answer.toLowerCase() === "y") return true;
          if (answer.toLowerCase() === "n") return false;
          throw Error("请输入 y 或 n。");
        });
        if (!keep) throw Error("可以选择另一张图片，或回车稍后添加。");
        return { source: file, name: "banner" + extension };
      },
    );
    const coverAlt = await ask(
      input,
      "封面替代文字 · 例如 夜晚的城市天际线 · 回车留空",
      (value) => value || null,
    );
    const askCoverOffset = (edge) =>
      ask(input, `封面${edge}裁切起点 · 0% 到 ${blogCoverOffsetMax}% · 回车居中`, (value) => {
        if (!value) return null;
        const offset = normalizeBlogCoverOffset(value);
        if (offset === null) throw Error(`请输入 0% 到 ${blogCoverOffsetMax}% 之间的比例`);
        return offset;
      });
    const coverTop = cover ? await askCoverOffset("顶部") : null;
    const coverLeft = cover ? await askCoverOffset("左侧") : null;
    const pinned = await ask(input, "置顶 · y 或 n，例如 y · 回车不置顶", (value) => {
      if (/^(?:y|yes|是)$/iu.test(value)) return true;
      if (!value || /^(?:n|no|否)$/iu.test(value)) return false;
      throw Error("请输入 y 或 n。");
    });
    return {
      title,
      name,
      date,
      cover,
      fields: {
        summary,
        category,
        "category-icon": icon,
        "cover-alt": coverAlt,
        "cover-top": coverTop,
        "cover-left": coverLeft,
        pinned,
      },
    };
  });
}

export async function readyInput(directory, name, date) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const names = [
    ...new Set(
      entries
        .flatMap((entry) => {
          if (entry.isDirectory()) return [entry.name];
          if (entry.isFile() && entry.name.endsWith(".md")) return [entry.name.slice(0, -3)];
          return [];
        })
        .filter((value) => blogPostName.test(value)),
    ),
  ].sort();
  if (!names.length) throw Error("目前没有草稿。先运行 make blog ACTION=new。");
  return questions(async (input) => {
    name ||= await selectPost(input, names, "草稿");
    date ||= await ask(input, "正式稿日期 · 例如 2026-12-03 10:30:00 · 回车沿用草稿日期", (value) =>
      dateOrDefault(value, ""),
    );
    return { name, date };
  });
}

function selectPost(input, names, label) {
  for (const [index, item] of names.entries()) console.log(`  ${index + 1}  ${item}`);
  return ask(input, `${label} · 输入编号或短名，例如 1 · 回车选择第一篇`, (value) => {
    const selection = !value ? names[0] : names.includes(value) ? value : names[Number(value) - 1];
    if (!selection) throw Error(`请从列表选择一篇${label}。`);
    return selection;
  });
}

export function withdrawInput(posts) {
  const names = [...new Set(posts.map(({ name }) => name))].sort();
  if (!names.length) throw Error("目前没有正式稿。");
  return questions((input) => selectPost(input, names, "正式稿"));
}

export function publicationTarget(defaultTarget, targets) {
  return questions((input) =>
    ask(input, `发布到 · ${targets.join("、")} · 回车选择 ${defaultTarget}`, (value) => {
      if (!value) return defaultTarget;
      if (!targets.includes(value)) throw Error(`请选择 ${targets.join("、")}。`);
      return value;
    }),
  );
}
