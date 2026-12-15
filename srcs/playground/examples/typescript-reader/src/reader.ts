export interface Reader<T> {
  read(): T;
}

export class StaticReader implements Reader<string> {
  read(): string {
    return "静态内容";
  }
}

/** 非空类型提示和调用层级的只读回归样例。 */
export function readValue(reader: Reader<string>) {
  const result = reader.read();
  return result;
}

export const sample = readValue(new StaticReader());
