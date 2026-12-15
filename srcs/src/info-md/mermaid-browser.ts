import mermaid from "mermaid";

type MermaidConfig = {
  theme: "default" | "neutral" | "dark" | "forest" | "base";
  background: string;
  scale: number;
  maxWidth: number;
  index?: number;
};

type MermaidImage = { dataUri: string; width: number; height: number; alt?: string };

let renderQueue: Promise<unknown> = Promise.resolve();
let renderSerial = 0;

function blobToDataUri(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(String(reader.result)));
    reader.addEventListener("error", () => reject(reader.error || new Error("无法读取 Mermaid PNG")));
    reader.readAsDataURL(blob);
  });
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.addEventListener("load", () => resolve(image));
    image.addEventListener("error", () => reject(new Error("浏览器无法载入 Mermaid SVG")));
    image.src = url;
  });
}

async function render(source: string, config: MermaidConfig): Promise<MermaidImage> {
  mermaid.initialize({
    startOnLoad: false,
    theme: config.theme,
    securityLevel: "strict",
    htmlLabels: false,
    deterministicIds: true,
    deterministicIDSeed: `info-md-${config.index ?? 0}`,
  });
  const id = `info-md-mermaid-${config.index ?? 0}-${renderSerial++}`;
  const { svg } = await mermaid.render(id, source);
  const documentNode = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = documentNode.documentElement;
  const parserError = documentNode.querySelector("parsererror");
  if (parserError) throw new Error(parserError.textContent || "Mermaid SVG 格式错误");
  const alt =
    root.querySelector(":scope > desc")?.textContent?.trim() ||
    root.querySelector(":scope > title")?.textContent?.trim();
  const viewBox = (root.getAttribute("viewBox") || "").split(/[\s,]+/u).map(Number);
  const naturalWidth =
    viewBox.length === 4 && viewBox.every(Number.isFinite)
      ? viewBox[2]
      : Number.parseFloat(root.getAttribute("width") || "800");
  const naturalHeight =
    viewBox.length === 4 && viewBox.every(Number.isFinite)
      ? viewBox[3]
      : Number.parseFloat(root.getAttribute("height") || "600");
  if (!(naturalWidth > 0) || !(naturalHeight > 0)) throw new Error("Mermaid 图尺寸无效");
  const logicalWidth = Math.min(config.maxWidth, naturalWidth);
  const logicalHeight = Math.max(1, naturalHeight * (logicalWidth / naturalWidth));
  root.setAttribute("width", String(logicalWidth));
  root.setAttribute("height", String(logicalHeight));
  root.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  const serialized = new XMLSerializer().serializeToString(root);
  const svgBlob = new Blob([serialized], { type: "image/svg+xml;charset=utf-8" });
  const svgUrl = URL.createObjectURL(svgBlob);
  try {
    const image = await loadImage(svgUrl);
    const maxPixels = 16_000_000;
    const longestSideLimit = 8192;
    let pixelScale = config.scale;
    pixelScale = Math.min(pixelScale, longestSideLimit / logicalWidth, longestSideLimit / logicalHeight);
    pixelScale = Math.min(pixelScale, Math.sqrt(maxPixels / (logicalWidth * logicalHeight)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(logicalWidth * pixelScale));
    canvas.height = Math.max(1, Math.round(logicalHeight * pixelScale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("浏览器不支持 Canvas 2D");
    context.fillStyle = config.background;
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const png = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("PNG 编码失败"))), "image/png"),
    );
    return {
      dataUri: await blobToDataUri(png),
      width: Math.round(logicalWidth),
      height: Math.round(logicalHeight),
      alt: alt || undefined,
    };
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

export function renderMermaidBrowser(source: string, config: MermaidConfig): Promise<MermaidImage> {
  const task = renderQueue.then(() => render(source, config));
  renderQueue = task.catch(() => undefined);
  return task;
}
