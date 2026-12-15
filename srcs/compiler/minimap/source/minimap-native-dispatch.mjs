/** Host transport coalesces only CAS-confirmed misses. The browser's stable
 * descriptor/measurement API owns fragment semantics; changing these transport
 * limits or flush policy does not change fragment or raster producer identity. */
export function createNativeMinimapFragmentDispatcher(
  page,
  signal,
  {
    maxRows = 32,
    maxBytes = 1024 ** 2,
    maxInputRows = 512,
    maxInputBytes = 256 * 1024,
    styles,
    boundaries,
    layoutStyles = styles,
  } = {},
) {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1) throw Error("Invalid native descriptor wave bound");
  let pending = [],
    scheduled = false,
    tail = Promise.resolve(),
    serial = 0,
    failed,
    browserDirty = false;
  const installedResources = new Map();
  const schedule = () => {
    if (!scheduled) {
      scheduled = true;
      setImmediate(flush);
    }
  };
  const readyToFlush = () => {
    // A cohort is bounded by the caller's existing source-input batch. Wait
    // until each root is either done or waiting for a browser result: async CAS
    // lookup timing must not turn a 32-root wave into many one-row CDP calls.
    if (pending.some((row) => !row.cohort || row.cohort.waiting === row.cohort.remaining)) schedule();
  };
  const flush = () => {
    scheduled = false;
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    const next = tail.then(async () => {
      signal?.throwIfAborted();
      if (failed) throw failed;
      for (let offset = 0; offset < batch.length;) {
        signal?.throwIfAborted();
        const active = [],
          inputs = [],
          assumedResources = new Map(installedResources);
        let requestBytes = 0;
        for (let i = offset; i < batch.length && active.length < maxRows; i++) {
          const row = batch[i],
            resource = row.input.resource;
          let input = row.input;
          if (resource && assumedResources.get(input.i) === resource) {
            if (!row.residentInput) {
              row.residentInput = { ...input };
              delete row.residentInput.resource;
            }
            input = row.residentInput;
          }
          const bytes =
            input === row.input
              ? (row.bytes ??= Buffer.byteLength(JSON.stringify(input)))
              : (row.residentBytes ??= Buffer.byteLength(JSON.stringify(input)));
          if (active.length && requestBytes + bytes > maxBytes) break;
          active.push(row);
          inputs.push(input);
          requestBytes += bytes;
          if (input.resource) assumedResources.set(input.i, resource);
          if (requestBytes >= maxBytes) break;
        }
        // Both resident descriptors and deferred measured output need release.
        // Mark before dispatch so a partially failing browser operation stays dirty.
        browserDirty = true;
        const response = await page.evaluate(
          (jobs, rows, bytes) => window.minimapBuild.measureMany(jobs, rows, bytes),
          inputs,
          maxRows,
          maxBytes,
        );
        if (!response.consumed) throw Error("Native fragment batch made no progress");
        // A successful measureMany installs every explicitly sent resource, also
        // for deferred cached results. Confirm only after the browser response.
        for (const input of inputs) if (input.resource) installedResources.set(input.i, input.resource);
        for (let i = 0; i < response.consumed; i++) batch[offset + i].resolve(response.values[i]);
        offset += response.consumed;
      }
    });
    next.catch((error) => {
      failed = error;
      for (const item of batch) item.reject(error);
    });
    tail = next.catch(() => {});
  };
  const exclusive = (run) => {
    // Descriptor discovery can be needed by a still-active cohort member. It
    // must never queue behind browser measurements intentionally held for it.
    if (pending.length) flush();
    const next = tail.then(() => {
      signal?.throwIfAborted();
      if (failed) throw failed;
      return run();
    });
    tail = next.catch(() => {});
    return next;
  };
  const measure = (input, cohort) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted || failed) {
        reject(failed ?? signal.reason);
        return;
      }
      if (cohort) cohort.waiting++;
      let settled = false;
      const finish = (operation, value) => {
        if (settled) return;
        settled = true;
        if (cohort) cohort.waiting--;
        operation(value);
      };
      // The native ReadingRenderProfile consumes only these paint/layout controls.
      // Cache-only font signatures and author-environment strings remain in the
      // host's proof/layout keys instead of being serialized with every request.
      const profile =
        input.profile &&
        Object.fromEntries(
          ["width", "fontScale", "codeFontScale", "dslFontScale", "theme"].map((name) => [
            name,
            input.profile[name],
          ]),
        );
      pending.push({
        input: { ...input, profile, token: ++serial },
        cohort,
        resolve: (value) => finish(resolve, value),
        reject: (error) => finish(reject, error),
      });
      readyToFlush();
    });
  const ready = exclusive(async () => {
    if (styles !== undefined)
      await page.evaluate(
        (styles, boundaries, layoutStyles) =>
          window.minimapBuild.dependenciesPlan(styles, boundaries, layoutStyles),
        styles,
        boundaries,
        layoutStyles,
      );
    // The existing evidence API reads and authenticates the shared catalogue,
    // even for no requested IDs. Finish that I/O before fragment descriptions
    // mix fetch completions with synchronous clone/parse/serialization work.
    await page.evaluate(() => window.minimapBuild.headingEvidence([]));
  });
  ready.catch((error) => {
    failed = error;
  });
  return {
    inputBatch: (from) =>
      exclusive(() =>
        page.evaluate(
          (from, maxRows, maxBytes) => {
            // Only current fingerprints cross this larger wave. The descriptor producer
            // remains lazy and actual describe/measure cohorts retain their small bound.
            const rows = [],
              encoder = new TextEncoder();
            let bytes = 2;
            for (let i = from; rows.length < maxRows; i++) {
              const [row] = window.minimapBuild.inputBatch(i, 1);
              if (!row) break;
              const size = encoder.encode(JSON.stringify(row)).length + Number(rows.length > 0);
              // A single indivisible fingerprint is allowed to make forward progress.
              if (rows.length && bytes + size > maxBytes) break;
              rows.push(row);
              bytes += size;
              if (bytes >= maxBytes) break;
            }
            return rows;
          },
          from,
          maxInputRows,
          maxInputBytes,
        ),
      ),
    describeIndices: (indices) =>
      exclusive(async () => {
        for (const i of indices) installedResources.delete(i);
        if (indices.length) browserDirty = true;
        const values = [];
        // Fingerprint cohorts can contain up to 512 rows; their host IR block
        // boundaries do not grant a larger concurrent browser scene.
        for (let from = 0; from < indices.length; from += maxRows) {
          signal?.throwIfAborted();
          const rows = await page.evaluate(
            (indices) => window.minimapBuild.describeIndices(indices),
            indices.slice(from, from + maxRows),
          );
          values.push(...rows);
        }
        return values;
      }),
    headingEvidence: (ids) =>
      exclusive(() => page.evaluate((ids) => window.minimapBuild.headingEvidence(ids), ids)),
    measure,
    cohort(count) {
      const cohort = { remaining: count, waiting: 0 };
      return {
        measure: (input) => measure(input, cohort),
        async waitForShared(promise) {
          // Equal resources share one CAS computation. Its other consumers are
          // waiting too, even though only the owner submits a browser request.
          cohort.waiting++;
          readyToFlush();
          try {
            return await promise;
          } finally {
            cohort.waiting--;
          }
        },
        complete() {
          cohort.remaining--;
          readyToFlush();
        },
      };
    },
    describe: (from) =>
      exclusive(() => {
        installedResources.clear();
        browserDirty = true;
        return page.evaluate(
          (from, rows, bytes) => window.minimapBuild.describeMany(from, rows, bytes),
          from,
          maxRows,
          maxBytes,
        );
      }),
    proof: (i, profile) => measure({ kind: "proof", i, profile }),
    render: (i, profile) => measure({ kind: "layout", i, profile }),
    release: () =>
      exclusive(async () => {
        // Input fingerprints, dependency plans and heading evidence install neither
        // descriptions nor pendingMeasured results. Preserve queue ordering while
        // avoiding a CDP round trip when this cohort only restored host cache rows.
        if (!browserDirty) return;
        installedResources.clear();
        await page.evaluate(() => window.minimapBuild.releaseDescriptions());
        browserDirty = false;
      }),
  };
}
