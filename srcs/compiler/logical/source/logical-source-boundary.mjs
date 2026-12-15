export const logicalSourceBoundary = () =>
  Object.assign(Error("Source streaming needs the original native contribution boundary"), {
    code: "LOGICAL_SOURCE_STREAM_BOUNDARY",
  });
