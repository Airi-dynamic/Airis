const wallpapers = {
  halo: "sketch-halo",
  turn: "sketch-look-back",
  front: "sketch-front-view",
  "look-up": "sketch-look-up",
  profile: "sketch-portrait",
  side: "sketch-side-view",
  sneakers: "sketch-sneakers",
  soul: "sketch-soul",
};

// Select before loading any image. A reload in the same tab excludes the previous choice.
const selectWallpaper = `(() => {
  const files = ${JSON.stringify(wallpapers)};
  const image = document.currentScript.previousElementSibling;
  const key = "airi-blog-wallpaper";
  let previous;
  try { previous = sessionStorage.getItem(key); } catch {}
  const available = Object.keys(files).filter(file => file !== previous);
  const choice = available[Math.floor(Math.random() * available.length)];
  image.src = image.dataset.base + "blog-assets/wallpapers/" + files[choice] + ".webp?ink=2";
  try { sessionStorage.setItem(key, choice); } catch {}
})();`;

export function ReaderBackdrop({ siteBase }: { siteBase: string }) {
  return (
    <>
      <img className="blog-wallpaper" data-base={siteBase} alt="" decoding="async" />
      <script dangerouslySetInnerHTML={{ __html: selectWallpaper }} />
    </>
  );
}
