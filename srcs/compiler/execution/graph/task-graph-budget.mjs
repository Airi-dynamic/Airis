const GiB = 2 ** 30;
export const semanticStreamConsumerBaseBytes = 256 * 2 ** 20;
export const semanticStreamProducerBytes = 2 * GiB;
export const graphLeafBaseBytes = 512 * 2 ** 20;
/** Choose memory/NAV capacity with the original reference reservation, then return
 * borrowed product bytes to document models. Both batch and streaming paths
 * retain the complete producer lease through frontend retirement and stream drain.
 * Concurrency is bounded by this invocation's granted
 * memory and largest producer, rather than just its configured CPU count. */
export function taskGraphBudget(plan, { minimumDocumentBytes = 0, executionPasses } = {}) {
  if (!Number.isSafeInteger(minimumDocumentBytes) || minimumDocumentBytes < 0)
    throw Error("invalid graph document working set");
  const coordinatorBytes = Math.min(4 * GiB, Math.floor(plan.memoryBytes / 16));
  // Preserve the original concurrency and NAV planning capacity.
  // Released reference capacity must not select additional native leaf heaps.
  const streaming =
    executionPasses === undefined || Boolean(executionPasses.phaseHandoff && executionPasses.blockStream);
  const resultBytes = streaming ? Math.min(8 * GiB, Math.floor(plan.memoryBytes / 8)) : 0;
  for (let workers = plan.workers - 1; workers >= 1; workers--) {
    const leafHeapBytes = workers * graphLeafBaseBytes;
    const memoryBytes = plan.memoryBytes - coordinatorBytes - resultBytes - leafHeapBytes;
    const documentHeadroom = Math.min(4 * GiB, Math.floor(memoryBytes / 4));
    // Native page/render leaves require up to 2 GiB. A document that pauses
    // with its model retained must leave room for at least that producer.
    if (
      memoryBytes < semanticStreamProducerBytes ||
      minimumDocumentBytes + Math.max(semanticStreamProducerBytes, documentHeadroom) > memoryBytes
    )
      continue;
    // Queue entries alias complete producer products, whose full lease stays
    // live. Coordinator space covers the bounded queue control objects. Size
    // headroom from the unified capacity, retaining B for one cold producer
    // and enough space for the largest admitted document.
    const modelBytes = memoryBytes + resultBytes + leafHeapBytes;
    const producerHeadroom = Math.max(
      semanticStreamProducerBytes,
      Math.min(
        4 * GiB,
        Math.floor((modelBytes - graphLeafBaseBytes) / 4),
        modelBytes - minimumDocumentBytes - graphLeafBaseBytes,
      ),
    );
    const canStream = producerHeadroom >= semanticStreamConsumerBaseBytes + semanticStreamProducerBytes;
    // CPU slots do not allocate isolates. Each real leaf is created lazily and
    // charged its base by admission; potential unused leaf heaps must not also
    // reduce CPU concurrency. Keep the established memory/NAV/headroom bounds.
    return Object.freeze({
      workers: plan.workers - 1,
      coordinatorBytes,
      resultBytes: 0,
      leafHeapBytes: 0,
      leafBaseBytes: graphLeafBaseBytes,
      memoryBytes: modelBytes,
      referenceStreamEligible: streaming && canStream,
      navigationMemoryBytes: memoryBytes,
      documentHeadroom: producerHeadroom + graphLeafBaseBytes,
    });
  }
  return null;
}
