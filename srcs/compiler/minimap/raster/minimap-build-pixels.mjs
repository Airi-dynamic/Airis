export function createMinimapPixels(page) {
  const render = (width, height, scale, images) =>
    page.evaluate(
      async (width, height, scale, images) => {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height * scale;
        const context = canvas.getContext("2d");
        context.imageSmoothingQuality = "high";
        for (const part of images) {
          const image = new Image();
          image.src = part.image;
          await image.decode();
          const sourceWidth = part.sourceWidth ?? image.width,
            sourceHeight = part.sourceHeight ?? image.height;
          context.drawImage(
            image,
            0,
            part.sourceTop ?? 0,
            sourceWidth,
            sourceHeight,
            0,
            part.top,
            part.width ?? sourceWidth,
            part.height ?? sourceHeight,
          );
          image.src = "";
        }
        const output = document.createElement("canvas");
        output.width = width;
        output.height = height;
        const target = output.getContext("2d");
        target.imageSmoothingQuality = "high";
        target.drawImage(canvas, 0, 0, width, height);
        const result = output.toDataURL("image/png");
        canvas.width = output.width = 1;
        return result;
      },
      width,
      height,
      scale,
      images,
    );
  return {
    resize: (image, width, height) => render(width, height, 1, [{ image, top: 0, width, height }]),
    compose: render,
  };
}
