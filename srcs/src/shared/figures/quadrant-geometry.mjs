/** Reserve annotation space before sizing the coordinate field. Points keep
 * their authored coordinates; dense labels need no off-screen legend columns. */
export const quadrantPlotWidth = (available) =>
  Math.max(480, Math.min(1000, available - 100 - Math.min(300, available * 0.28)));
