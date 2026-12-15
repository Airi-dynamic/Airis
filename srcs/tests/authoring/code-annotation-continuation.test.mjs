import test from "node:test";
import assert from "node:assert/strict";
import { analyzeCodeBlock } from "../../scripts/authoring/comments/code-annotations.mjs";

const audit = (text, extra = {}) => analyzeCodeBlock({ text, language: "cpp", ...extra });
const missing = (text) => audit(text).uncovered.map((row) => row.text);

test("C++ continued signatures and nested call operands share concrete explanations", () => {
  const text = `void send(const Request& req,
          Response* resp) { // 将本次请求的状态写入调用方保有的响应。
  format("book:{} state:{}", // 拒绝消息同时携带书目身份和当前状态。
         book->name(), convert(state));
}`;
  assert.deepEqual(missing(text), []);
});
test("a default parameter does not turn a function body into an aggregate initializer", () => {
  const text = `template <typename Request, typename Response>
Status check(const Request& req, // 验证书目请求，拒绝空书名。
             Response* resp, bool validate_title = true) {
  independent();
  format("book:{}", // 拒绝消息保留书目身份。
         book->name());
}`;
  assert.deepEqual(missing(text), ["independent();"]);
});
test("stream and multiline comparisons are one expression, not independent physical operations", () => {
  assert.deepEqual(
    missing(`LOG_WARN << "book:" << book->name()
         << " failed:" << status; // 记录失败书目与实际错误，便于关联同次请求。
bool stale = current > deadline
          && current - deadline > allowance; // 仅在越过容忍窗口后判定读取进度过旧。`),
    [],
  );
});
test("signature and condition comments never cover function bodies or unbraced branches", () => {
  const text = `void send(const Request& req,
          Response* resp) { // 将请求结果交给调用方响应。
  unannotated();
}
if (ready &&
    connected) // 连接和就绪状态同时成立才允许发送。
  unsafe();`;
  assert.deepEqual(missing(text), ["unannotated();", "unsafe();"]);
});
test("an inline body or two statements on one physical row cannot admit either statement", () => {
  const text = `send(first,
     second); unannotated(); // 发送两个请求参数。
if (ready &&
    connected) unsafe(); // 连接就绪后发送。`;
  assert.ok(missing(text).some((line) => line.includes("send(first")));
  assert.ok(missing(text).some((line) => line.includes("if (ready")));
});
test("macros and incomplete expressions are never continued admissions", () => {
  const text = `#define SEND(a, b) \\
  send(a, b) // 把两个参数提交到节点。
void send(const Request& req, // 把结果交给业务响应。
          Response* resp`;
  assert.ok(missing(text).some((line) => line.startsWith("#define")));
  assert.ok(missing(text).some((line) => line.includes("Response* resp")));
});
test("comments, quoted delimiters and raw literal bytes do not create statement boundaries", () => {
  const text = `format("; { ) // not a comment", /* ) ; { */
       book->name()); // 错误消息携带书目身份，字符串中的符号保持原样。
const auto query = R"q(first ; { // literal
second ) /* also literal */
)q"; // 保存发送给查询端的完整请求文本。`;
  const result = audit(text);
  assert.deepEqual(result.uncovered, []);
  assert.equal(result.sourceText, text);
  assert.ok(result.sourceText.includes("first ; { // literal"));
});
test("lambda bodies inside a call and independent declaration members stay checked", () => {
  const text = `submit([&]() {
  unannotated();
}, target); // 将结果通知等待者。
struct Record {
  int unannotated;
}; // 保存请求结果。`;
  assert.ok(missing(text).includes("unannotated();"));
  assert.ok(missing(text).includes("int unannotated;"));
});
test("absence, exact filler templates and English-only text do not propagate", () => {
  for (const suffix of [
    "",
    " // 调用当前函数",
    " // 继续补全上一行的参数、条件或表达式",
    " // send request",
  ]) {
    const result = audit(`send(first,${suffix}\n     second);`);
    assert.ok(
      result.uncovered.some((line) => line.line === 2),
      suffix,
    );
  }
});
test("plain numeric/string aggregate continuation is one value, not an executable block", () => {
  assert.deepEqual(
    missing(`const int primes[] = { // 哈希表扩容在这些质数桶数中选择下一档。
  17, 37, 67,
  131, 257,
};
const char* files[] = { // 快照复制仅接受这些固定配置文件名。
  "meta.conf",
  "engine.conf"
};`),
    [],
  );
  const result = missing(`auto callbacks = { // 等待完成后通知调用者。
  [] { unannotated(); }
};`);
  assert.ok(result.some((line) => line.includes("unannotated")));
});
test("included integer initializer fragments require an explanation and reject executable additions", () => {
  assert.deepEqual(
    missing(`101,103,107, // 负载均衡失败后从这些质数中随机选择遍历步长。
109,113,127,
131,137`),
    [],
  );
  assert.equal(missing("101,103,\n107,109").length, 2);
  assert.ok(
    missing(`101,103, // 随机步长的质数候选。
unexplained();`).includes("unexplained();"),
  );
});
test("book index raw literals are admitted from their closing explanation without rewriting bytes", () => {
  const text = `static const std::string S_BOOK_INDEX_HEAD = R"delimiter(
{
    "fields": [{
        "slot": 0,
        "name": "title",
        "format": "text"
    }],
    "books": [)delimiter"; // 先写字段定义和书目数组开头，随后逐条填入书名。

static const std::string S_BOOK_INDEX_TAIL = R"delimiter(]
}
)delimiter"; // 填完书目后闭合 JSON 数组和索引对象。`;
  const result = audit(text);
  assert.deepEqual(result.uncovered, []);
  assert.equal(result.sourceText, text);
});
