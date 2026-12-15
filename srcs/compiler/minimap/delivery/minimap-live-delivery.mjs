import {
  packNativeMinimapFragments,
  readMinimapFragmentPackState,
  withMinimapFragmentRecovery,
} from "../source/minimap-fragment-pack.mjs";
import { minimapFragmentPackingRecipe } from "../source/minimap-fragment-pack-recipe.mjs";
import { minimapBuildProfiles } from "../execution/minimap-build-profiles.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { prepareNativeMinimapProducer, nativeMinimapProducer } from "../browser/minimap-native-producer.mjs";
import {
  validNativeMinimapProduct,
  readNativeMinimapProduct,
  applyNativeMinimapProduct,
  nativeMinimapProductProfiles,
} from "./minimap-native-product.mjs";
import { executeNativeMinimap } from "../execution/minimap-native-host.mjs";
import { computeNativeMinimapVisual } from "./minimap-native-visual.mjs";
import { minimapResourcesPresent } from "./minimap-resource-membership.mjs";
import { prepareLogicalMinimapPixels } from "../logical/minimap-logical-capture.mjs";
import { logicalNativeMinimapProduct } from "../logical/minimap-logical-product.mjs";
const computeLiveMinimapDelivery = async (options, producerToken) => {
  if (!/<article\b[^>]*\bdata-logical-window[\s>]/u.test(options.html))
    return executeNativeMinimap(options, computeNativeMinimapVisual);
  const started = performance.now(),
    value = await prepareLogicalMinimapPixels({ ...options, producer: producerToken, sidebars: true }),
    productStarted = performance.now(),
    product = await logicalNativeMinimapProduct({
      ...options,
      ...value,
      store: options.session.store,
    }),
    rows = value.profiles.reduce((sum, profile) => sum + profile.rowDirectory.count, 0);
  return {
    product,
    resources: value.resources,
    rows,
    profileCount: value.profiles.length,
    computed: rows,
    reused: 0,
    timings: { computeMs: performance.now() - started, productMs: performance.now() - productStarted },
  };
};

/** The receipt owns every image and native fragment, including on a cache hit.
 * An unchanged build never launches Chrome. Missing blobs invalidate the receipt
 * and rebuild only the missing block or atlas tile through their own nodes. */
export async function prepareLiveMinimapDelivery(options) {
  const { html, css, session, emit, signal } = options;
  if (!html.includes("reading-map-manifest") || !html.includes('class="content'))
    return { html, resources: new Map(), computed: 0, reused: 0 };
  const jobs = minimapBuildProfiles(options);
  const producerToken = options.producer ?? (await prepareNativeMinimapProducer({ session })),
    producer = nativeMinimapProducer(producerToken);
  const dependency = producer.key;
  await producer.assertCurrent();
  let computed = 0,
    reused = 0,
    freshProduct,
    timings = null;
  const resourceHash = (file) => {
    const match = /^reading-map\/([a-f0-9]{64})\.bin$/u.exec(file);
    if (!match) throw Error("invalid native minimap resource");
    return match[1];
  };
  const rawDelivery = (activeSession = session) =>
    activeSession.node(
      "minimap-native-delivery",
      2,
      {
        html: keyOf(html),
        css: keyOf(css),
        jobs,
        inline: !!options.inline,
        pageName: options.pageName ?? "",
      },
      [dependency],
      async () => {
        const value = await computeLiveMinimapDelivery(
          {
            ...options,
            session: activeSession,
            jobs,
            producer,
          },
          producerToken,
        );
        computed = value.computed;
        reused = value.reused;
        timings = value.timings;
        await producer.assertCurrent();
        freshProduct = value.product;
        return {
          product: {
            version: 1,
            append: await activeSession.store.put(value.product.append),
            prepend: value.product.prepend ? await activeSession.store.put(value.product.prepend) : null,
            rows: value.rows,
            profiles: value.profileCount,
          },
          resources: [...value.resources.keys()],
        };
      },
      {
        signal,
        verify: (value) =>
          validNativeMinimapProduct(value?.product) &&
          Array.isArray(value.resources) &&
          value.resources.every(
            (file) => typeof file === "string" && /^reading-map\/[a-f0-9]{64}\.bin$/u.test(file),
          ),
        restore: async (value) => {
          if (
            !(await activeSession.store.has(value.product.append)) ||
            (value.product.prepend && !(await activeSession.store.has(value.product.prepend)))
          )
            return false;
          if (
            !(await minimapResourcesPresent(activeSession.store, value.resources.map(resourceHash), signal))
          )
            return false;
          reused = value.product.rows;
          return true;
        },
      },
    );
  let packedWork;
  const packingRecipe = options.inline ? null : await minimapFragmentPackingRecipe();
  const result = options.inline
    ? await rawDelivery()
    : await session.node(
        "minimap-native-fragment-delivery",
        1,
        { html: keyOf(html), css: keyOf(css), jobs, pageName: options.pageName ?? "" },
        [dependency, packingRecipe],
        async () => {
          return withMinimapFragmentRecovery(
            { session, previousProduct: options.previousProduct, pageName: options.pageName ?? "", signal },
            async (activeSession) => {
              const raw = await rawDelivery(activeSession),
                source =
                  freshProduct ?? (await readNativeMinimapProduct(activeSession.store, raw.value.product));
              // A changed pack can contain unchanged logical members whose only current
              // copy is in its old pack. Keep the read-only view alive through repacking.
              const packed = await packNativeMinimapFragments({
                store: activeSession.store,
                product: source,
                reference: raw.value.product,
                previousProduct: options.previousProduct,
                producer: dependency,
                recipe: packingRecipe,
                pageName: options.pageName ?? "",
                resources: raw.value.resources,
                signal,
              });
              freshProduct = packed.product;
              packedWork = packed.work;
              return { product: packed.reference, resources: packed.resources };
            },
          );
        },
        {
          signal,
          verify: (value) =>
            validNativeMinimapProduct(value?.product) &&
            Array.isArray(value.resources) &&
            value.resources.every(
              (file) => typeof file === "string" && /^reading-map\/[a-f0-9]{64}\.bin$/u.test(file),
            ),
          restore: async (value) => {
            if (
              !(await session.store.has(value.product.append)) ||
              (value.product.prepend && !(await session.store.has(value.product.prepend)))
            )
              return false;
            const state = await readMinimapFragmentPackState(session.store, value.product, {
              producer: dependency,
              pageName: options.pageName ?? "",
            });
            if (!state || state.recipe !== packingRecipe) return false;
            if (!(await minimapResourcesPresent(session.store, value.resources.map(resourceHash), signal)))
              return false;
            reused = value.product.rows;
            return true;
          },
        },
      );
  await producer.assertCurrent();
  const product = freshProduct ?? (await readNativeMinimapProduct(session.store, result.value.product));
  const resources = new Map(),
    resourceReferences = new Map();
  for (const file of result.value.resources) {
    const digest = resourceHash(file);
    resourceReferences.set(file, digest);
    await options.emitReference?.(digest, file);
    if (options.materializeResources !== false || emit) {
      const bytes = await session.store.get(digest);
      if (!bytes) throw Error("Missing minimap product " + digest);
      resources.set(file, bytes);
      await emit?.(bytes, digest);
    }
  }
  let profiles;
  return {
    get html() {
      return applyNativeMinimapProduct(html, product);
    },
    resources,
    resourceReferences,
    preparedText: product,
    product: result.value.product,
    profileCount: result.value.product.profiles,
    get profiles() {
      return (profiles ??= nativeMinimapProductProfiles(product));
    },
    computed,
    reused,
    timings: timings ? { ...timings, packing: packedWork } : packedWork ? { packing: packedWork } : null,
  };
}
