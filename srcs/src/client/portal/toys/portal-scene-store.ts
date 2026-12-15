/* ---------- 场景文件工作区（浏览器本地） ----------
   `${PORTAL_HOME}/scenes/*.json`，终端里可读写，`simula --scene` 从它载入。

   存**原文**而不是解析后的场景：文件是用户的源码，缩进、字段顺序、乃至此刻还写错的
   那半行都要原样留着 —— 存成结构化对象再吐回来，等于每次打开都替用户重排一遍，
   他改过的地方就再也认不出来了。 */
import { lsGet, lsSet } from "../../util";
import { SCENE_NAME_PATTERN } from "../portal-filesystem";

/** 索引整份存在一个键里：场景文件是手写的小 JSON，几十个也就几十 KB。 */
const SCENE_INDEX_KEY = "airi-terminal-scenes";

export type StoredScene = { name: string; text: string; updatedAt: number };

/** 存储口。测试注入 Map 版 —— node 里 `localStorage` 要 `--localstorage-file` 才有。 */
export type SceneIndexStorage = { read(): string | null; write(value: string): void };

/**
 * 索引可能被别的标签页写坏（同源的旧版本、手动改过的 localStorage），坏条目丢掉即可，
 * 不该因为一条烂数据把整份工作区清零。
 */
export function parseSceneIndex(text: string | null): StoredScene[] {
  if (!text) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const scenes = new Map<string, StoredScene>();
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const { name, text: body, updatedAt } = entry as Record<string, unknown>;
    if (typeof name !== "string" || !SCENE_NAME_PATTERN.test(name) || typeof body !== "string") continue;
    scenes.set(name, {
      name,
      text: body,
      updatedAt: typeof updatedAt === "number" && Number.isFinite(updatedAt) ? updatedAt : 0,
    });
  }
  return [...scenes.values()];
}

export function serializeSceneIndex(scenes: readonly StoredScene[]): string {
  return JSON.stringify(scenes);
}

/** 按名字排序：`ls` 的输出不该取决于用户先写了哪个文件。 */
const byName = (left: StoredScene, right: StoredScene): number => left.name.localeCompare(right.name, "en");

export function createSceneStore(storage: SceneIndexStorage, now: () => number = Date.now) {
  const load = (): StoredScene[] => parseSceneIndex(storage.read());
  const save = (scenes: readonly StoredScene[]): void => storage.write(serializeSceneIndex(scenes));
  return {
    list: (): StoredScene[] => load().sort(byName),
    /** 不存在与「存在但是空文件」是两回事，所以返回 `string | null` 而不是空串。 */
    read(name: string): string | null {
      return load().find((scene) => scene.name === name)?.text ?? null;
    },
    write(name: string, text: string): void {
      if (!SCENE_NAME_PATTERN.test(name)) throw new Error(`invalid scene name: ${name}`);
      save([...load().filter((scene) => scene.name !== name), { name, text, updatedAt: now() }]);
    },
    remove(name: string): boolean {
      const scenes = load();
      const remaining = scenes.filter((scene) => scene.name !== name);
      if (remaining.length === scenes.length) return false;
      save(remaining);
      return true;
    },
  };
}

export const sceneStore = createSceneStore({
  read: () => lsGet(SCENE_INDEX_KEY),
  write: (value) => lsSet(SCENE_INDEX_KEY, value),
});
