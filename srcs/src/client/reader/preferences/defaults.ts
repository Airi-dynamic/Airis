/**
 * 窗口全部可调节功能的默认值 —— 直接取自 `config/public/*.yaml` 这一组 schema。
 *
 * 这里**不再**手写镜面接口再 `as` 断言：断言会赦免「接口里有、JSON 里没有」的死键，
 * `reader.search` 曾有 6 个这样的键（`inputDebounceMs` / `renderDebounceMs` /
 * `inlineSliceMs` / `summaryPad` / `summaryFallback` / `hitCap`）在 schema 里发布、
 * 被校验、却没有任何读者。直接引用 schema 的类型，键的存在性由 JSON 决定。
 *
 * 分组与消费者（字段级单位见 `npm run audit:config`）：
 * - `reticleBehavior`  reticle.ts
 * - `scrollbar`        region-scrollbars.ts + app-tokens.css 度量
 * - `search`           client/search/*.ts
 * - `layout`           app.ts / util.ts
 * - `dslDetails`       dsl-details.ts
 * - `chain`            chain.ts
 * - `diagram`          diagram.ts / diagram-worker.ts
 * - `bookmarks`        bookmarks.ts
 * - `metrics`          app-tokens.css 用 var() 兜底，app.ts 启动时写入
 *
 * 顶层扁平键（theme/leftOpen/…）是早期形态，保留给既有引用；新消费方一律
 * 走 `DEFAULTS.<组>.<键>`。布尔型持久化到 localStorage 时用 "1"/"0"（见 app.ts 的
 * lsGet/lsSet）。首次访问（localStorage 无记录）时生效；用户手动切换后会被记住。
 */
import { PUBLIC_CONFIG } from "../../../shared/public-config";

export const DEFAULTS = PUBLIC_CONFIG.reader;
