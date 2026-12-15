import { payloadPackReference } from "./payload-pack.mjs";
import { logicalRangeRefValid } from "../logical/logical-range.mjs";

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
// A normal atomic component can span several physical packs. This is the
// network preparation budget, independent of any one pack's byte limit.
export const PAYLOAD_MOUNT_GROUP_MAX_BYTES = 1024 * 1024;
export function payloadMountGroupValid(value) {
  return (
    value?.version === 1 &&
    value.kind === "payload-mount-group" &&
    hash(value.key) &&
    hash(value.root) &&
    (value.document === undefined || hash(value.document)) &&
    (value.placement === undefined ||
      (hash(value.document) &&
        logicalRangeRefValid(value.placement?.content) &&
        Number.isSafeInteger(value.placement.ordinal) &&
        value.placement.ordinal >= 0)) &&
    (value.textLayout === undefined ||
      ((value.document === undefined ? value.textLayout?.root === undefined : hash(value.textLayout?.root)) &&
        value.textLayout?.record?.key === value.key &&
        hash(value.textLayout.record.node) &&
        value.textLayout.record.from === undefined &&
        value.textLayout.record.to === undefined &&
        logicalRangeRefValid(value.textLayout.record.presentationText?.nodes) &&
        ((value.document === undefined && value.textLayout.from === undefined) ||
          (Number.isSafeInteger(value.textLayout.from) && value.textLayout.from >= 0)) &&
        Number.isSafeInteger(value.textLayout.extent) &&
        value.textLayout.extent > 0)) &&
    typeof value.complete === "boolean" &&
    typeof value.wholePacks === "boolean" &&
    (!value.wholePacks || value.complete) &&
    Array.isArray(value.members) &&
    value.members.length > 0 &&
    value.members.every((member) => {
      if (!Array.isArray(member) || member.length !== 2 || !hash(member[0])) return false;
      const [digest, address] = member;
      if (address === "content-shards/" + digest + ".bin") return true;
      if (
        typeof address !== "string" ||
        !/^content-shards\/[a-f0-9]{64}\.bin#airi-payload=\d+,\d+$/u.test(address)
      )
        return false;
      try {
        return Boolean(payloadPackReference(address));
      } catch {
        return false;
      }
    }) &&
    value.members.some(([digest]) => digest === value.root) &&
    (value.document === undefined || value.members.some(([digest]) => digest === value.document))
  );
}
