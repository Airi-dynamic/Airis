/** Navigation depends on the ordered title projection, not document bodies.
 * The caller supplies the same shared page-meta implementation used by the CLI. */
export async function cachedNavigation(session, { collection, titles, algorithmKey, build }) {
  let built = 0;
  const result = await session.node(
    "collection-navigation",
    1,
    { collection, titles },
    [algorithmKey],
    () => {
      built++;
      return build(
        titles.map(({ id, title }) => ({ id, title })),
        collection,
      );
    },
    {
      verify: (rows) =>
        Array.isArray(rows) &&
        rows.every(
          (row) =>
            row &&
            typeof row.slug === "string" &&
            typeof row.title === "string" &&
            (row.num === null || typeof row.num === "string"),
        ),
    },
  );
  return { chapters: result.value, counters: { navigationBuilt: built, navigationReused: 1 - built } };
}
