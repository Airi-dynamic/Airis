export type LogicalMapStateOwner = {
  kind: "fold" | "diagram-view" | "analytic-view" | "code-view" | "gantt-presentation" | "component-input";
  owner: string;
};

/** These are the existing persisted domain addresses. A Gantt closed-track
 * tree or graph input generation belongs to its complete figure; finding its
 * paint owner never requires enumerating members or inventing another ID. */
export function logicalMapStateOwner(key: string): LogicalMapStateOwner | null {
  if (/^[a-f0-9]{64}$/u.test(key)) return { kind: "fold", owner: key };
  const [kind, address] = JSON.parse(key) as [LogicalMapStateOwner["kind"], unknown];
  if (
    ["diagram-view", "analytic-view", "code-view", "gantt-presentation", "component-input"].includes(kind) &&
    typeof address === "string"
  )
    return { kind, owner: address };
  return null;
}
