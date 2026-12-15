/** Rendering can overlap; every output transaction consumes the latest receipt. */
export function createMinimapPublicationQueue({ read, write, signal }) {
  let tail = Promise.resolve(),
    failure;
  return (key, operation) => {
    const result = tail.then(async () => {
      if (failure) throw failure;
      signal?.throwIfAborted();
      try {
        const value = await operation(await read(key));
        if (value) await write(key, value.receipt);
        return value;
      } catch (error) {
        failure = error;
        throw error;
      }
    });
    tail = result.catch(() => {});
    return result;
  };
}
