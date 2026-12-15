import test from "node:test";
import assert from "node:assert/strict";
import { analyzeCodeBlock } from "../../scripts/authoring/comments/code-annotations.mjs";
import {
  annotationSourceIdentity,
  analyzeCodeDisplay,
  sourceCommentIntegrity,
} from "../../scripts/authoring/comments/code-annotation-model.mjs";
import { comparableLines } from "../../render/code/excerpt-lines.mjs";
import { implicitSourceUnits } from "../../compiler/source/bindings/source-implicit.mjs";
import { mapExcerptLines } from "../../compiler/source/bindings/source-excerpt-mapping.mjs";
import { matchLines } from "../../scripts/eval-coverage.mjs";

const audit = (lines, language) => analyzeCodeBlock({ text: lines.join("\n"), language });
const texts = (result) => result.uncovered.map((row) => row.text);

test("Python logical continuations explain one call/list/tuple but not following statements", () => {
  const result = audit(
    [
      "def main(): # 协调者入口解析本轮参数。",
      "    parser.add_argument( # 选择实际调用的CLI路径。",
      '        "--cli",',
      '        default="/opt/example/cli",',
      '        help="CLI路径",',
      "    )",
      '    errors = ["Medium Error", # 设备日志按这些介质错误词判断故障。',
      '              "I/O error",',
      '              "EXT4-fs error"]',
      "    if (ready # 就绪后才允许执行本轮采样。",
      "        and configured):",
      "        unexplained()",
      "    return ( # 将标志及具体诊断交回设备检查入口。",
      "        failed,",
      "        hint,",
      "    )",
      "    other()",
    ],
    "python",
  );
  assert.deepEqual(texts(result), ["unexplained()", "other()"]);
});
test("Python triple-quoted native explanations and output samples preserve their bytes", () => {
  const lines = [
    "class SampleMetrics(object): # 保存一轮测量的统计。",
    '    """单次压测结果"""',
    "    def __init__(self): # 初始化本轮观测。",
    "        self.qps = 0 # 未采到吞吐时从零开始。",
    '        """',
    "        NAME UUID MOUNTPOINT",
    "        sample0 1234abcd /media/example",
    '        """',
    "        unexplained()",
  ];
  const result = audit(lines, "python");
  assert.deepEqual(texts(result), ["unexplained()"]);
  assert.equal(result.sourceText, lines.join("\n"));
});
test("assigned or executed Python triple strings and help text do not self-authorize", () => {
  const samples = [
    ['payload = """原样数据', "第二行", '"""'],
    ['"""原样数据""".format(unexplained())'],
    ["parser.add_argument(", '    "--cli",', '    help="选择CLI路径",', ")"],
    ["call(first, # 调用当前函数", "     second)"],
  ];
  for (const sample of samples) assert.ok(audit(sample, "python").uncovered.length, sample.join("\n"));
});
test("Python continuations do not cross semicolons or inline suite bodies", () => {
  const result = audit(
    [
      "send(first, # 发送这个目标的采样请求。",
      "     second); unexplained()",
      "if (ready # 准备完成后发送。",
      "    and configured): unexplained()",
    ],
    "python",
  );
  assert.ok(texts(result).some((line) => line.includes("second); unexplained")));
  assert.ok(texts(result).some((line) => line.includes("and configured")));
});
test("Shell multiline echo uses only the command's outside explanation", () => {
  const lines = [
    "echo '[Unit]",
    "Description=sample alarm Daemon",
    "ExecStart=/opt/sample/notify.sh",
    "# body bytes, not a source comment",
    "WantedBy=multi-user.target",
    "' > /etc/systemd/system/sample-alarm.service # 将完整unit写入systemd目录。",
    "unexplained",
  ];
  const result = audit(lines, "bash");
  assert.deepEqual(texts(result), ["unexplained"]);
  assert.equal(result.sourceText, lines.join("\n"));
});
test("Shell then/do are separators, not coverage for their bodies", () => {
  const result = audit(
    [
      "for var_name in BOOK_TITLE BOOK_AUTHOR # 逐个检查两项必填配置。",
      "do",
      '  if [[ -z "${!var_name}" ]]; # 空配置阻止启动。',
      "  then",
      "    unexplained",
      "  fi",
      "done",
    ],
    "bash",
  );
  assert.deepEqual(texts(result), ["unexplained"]);
});
test("quoted here-doc bytes remain data; their comments cannot explain the command", () => {
  const lines = [
    "cat <<'EOF' > service.conf # 安装这份固定服务配置。",
    "# 这是数据中的中文，不是文档旁注。",
    'echo "$(literal_bytes)"',
    "EOF",
    "unexplained",
  ];
  const result = audit(lines, "bash");
  assert.deepEqual(texts(result), ["unexplained"]);
  assert.equal(result.sourceText, lines.join("\n"));
  assert.ok(audit(["cat <<'EOF'", "# 仅有数据中的中文", "value", "EOF"], "bash").uncovered.length);
});
test("Shell command substitutions and compound commands cannot inherit literal coverage", () => {
  const samples = [
    ['echo "first', "$(unexplained)", '" > target # 生成配置文本。'],
    ["cat <<EOF > target # 安装配置文本。", "$(unexplained)", "EOF"],
    ["echo 'first", "last' > target; unexplained # 写入配置文本。"],
    ["echo 'first", "# 数据里的中文", "last'"],
  ];
  for (const sample of samples) assert.ok(audit(sample, "bash").uncovered.length, sample.join("\n"));
});
test("explicit CHECK_SAMPLE block annotations preserve identity, locator and coverage", () => {
  const slash = String.fromCharCode(92);
  const original = [
    `#define CHECK_SAMPLE(task, channel, result) ${slash}`,
    `    if (channel.HasError()) { ${slash}`,
    `        std::cerr << "request failed: " << channel.Message(); ${slash}`,
    `        return 1; /* original failure contract */ ${slash}`,
    `    } ${slash}`,
    `    if (result.code() != 0) { ${slash}`,
    `        std::cerr << "remote error: " << result.message() << std::endl; ${slash}`,
    `        return 1; ${slash}`,
    "    }",
  ].join("\n");
  const explanations = [
    "先检查传输和业务状态，失败结束当前命令。",
    "传输失败时不读取业务响应。",
    "输出通道失败原因。",
    "以非零码结束命令。",
    null,
    "继续检查服务端错误号。",
    "输出服务端拒绝状态。",
    "拒绝也以非零码结束命令。",
  ];
  const authored = original
    .split("\n")
    .map((line, index) =>
      explanations[index] ? line.slice(0, -2) + ` /*@ ${explanations[index]} */ ` + slash : line,
    )
    .join("\n");
  assert.deepEqual(texts(analyzeCodeBlock({ text: authored, language: "cpp" })), []);
  assert.equal(analyzeCodeDisplay({ text: authored, language: "cpp" }).sourceText, original);
  assert.deepEqual(
    annotationSourceIdentity({ text: authored, language: "cpp" }),
    annotationSourceIdentity({ text: original, language: "cpp" }),
  );
  assert.equal(sourceCommentIntegrity({ original, text: authored, language: "cpp" }).preserved, true);
  const document = (code) =>
    "```context\nsource: tools/sample_cli.cpp\ncontext:\n```\n\n```cpp\n" + code + "\n```";
  assert.equal(
    implicitSourceUnits(document(authored))[0].anchor.digest,
    implicitSourceUnits(document(original))[0].anchor.digest,
  );
  const policy = { ignoreIndentation: false, ignoreTrailingWhitespace: false };
  assert.deepEqual(comparableLines(authored, "cpp", policy), comparableLines(original, "cpp", policy));
  const mapping = mapExcerptLines(authored, original, "L1-L9", "cpp");
  assert.equal(mapping.length, 9);
  assert.deepEqual(mapExcerptLines(authored, original, "1-9", "cpp"), mapping);
  const coverage = matchLines(
    comparableLines(original, "cpp", policy),
    comparableLines(authored, "cpp", policy),
    {
      ...policy,
      allowAppendedComments: true,
      preserveSourceComments: true,
    },
  );
  assert.deepEqual(
    coverage,
    Array.from({ length: 9 }, (_, index) => [index, index]),
  );
});
test("unmarked original comments, literal marker bytes and changed tokens stay distinguishable", () => {
  const slash = String.fromCharCode(92);
  const original = `#define STOP ${slash}\n  return 1; ${slash}\n  finish()`;
  const unmarked = original.replace(`1; ${slash}`, `1; /* 原生块注释 */ ${slash}`);
  assert.equal(analyzeCodeDisplay({ text: unmarked, language: "cpp" }).sourceText, unmarked);
  const marked = original.replace(`1; ${slash}`, `1; /*@ 向命令调用者返回失败。 */ ${slash}`);
  const changed = marked.replace("return 1;", "return 0;");
  assert.notDeepEqual(
    annotationSourceIdentity({ text: original, language: "cpp" }),
    annotationSourceIdentity({ text: changed, language: "cpp" }),
  );
  const literal = `auto bytes = R"x(/*@ 这只是原始字节。 */ ${slash}\n)x";`;
  assert.equal(analyzeCodeDisplay({ text: literal, language: "cpp" }).sourceText, literal);
  const otherPosition = "send(/*@ 这是参数旁的原始注释。 */ value);";
  assert.equal(analyzeCodeDisplay({ text: otherPosition, language: "cpp" }).sourceText, otherPosition);
});
