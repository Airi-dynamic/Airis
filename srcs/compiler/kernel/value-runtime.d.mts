export function canonical(value: unknown): string;
export function immutable<T>(value: T): T;
export function certifyImmutable<T>(value: T): T;
export function isCertifiedImmutable(value: unknown): boolean;
export function captureCanonical<T>(value: T): T;
