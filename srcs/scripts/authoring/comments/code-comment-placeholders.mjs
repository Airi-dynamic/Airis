import { readFileSync } from "node:fs";

function sitePhrases() {
  const file = new URL("../../../../config/authoring-phrases.json", import.meta.url);
  try {
    const phrases = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(phrases) || !phrases.every((phrase) => typeof phrase === "string" && phrase.trim()))
      throw Error("authoring-phrases.json 应为非空短语组成的数组");
    return phrases;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return [];
  }
}

// Reject the exact filler templates emitted by the retired migration writer.
// This detects a known defect; it does not pretend to judge semantic accuracy.
const retiredPatterns =
  /(?:声明\s+\S+\s+元素及其当前属性或内容|设置\s+\S+\s+这一字段或配置项，并保留示例所需取值|说明\s+\S+\s+中“[^”]*”这一行的具体输入或操作|声明这一类型、成员或可见性，建立后续代码使用的结构|返回这一表达式的结果给当前调用方|控制这一分支或循环在当前条件下的执行路径|应用该注解，把下一项声明交给框架处理|引入\s+.+，供后续声明或调用使用|声明当前源码所属的包或命名空间|执行这一条终端命令或展示对应交互输入|记录这一条 HTTP 请求或响应事实|条件成立时进入这一条(?:状态、失败或可选功能分支|状态或失败分支|受保护的执行路径)|调用这一依赖推进当前任务，并保留结果供后续分支判断|进入这一(?:类型或方法的定义| helper 或任务方法的实现)|完成当前语句在这条执行链中的数据准备|声明并初始化本次任务所需的局部状态|把当前结果交回调用方并结束本函数|继续补充结构化访问日志的字段|源码说明这一字段、分支或兼容行为的既有约束|参与当前声明、参数组装或状态推进；具体值由相邻语句继续消费|这条源码注释界定下方语句的时间或行为约束|该语句继续构造当前结果或完成当前复合声明|(?:^|[；;])\s*(?:该条件成立时进入当前分支|把当前结果交回直接调用方|遍历当前集合或按条件持续处理|结束本轮并继续处理下一项|定义\s+\S+，承担[^；;。\n]+中的当前(?:职责|步骤)|计算并保存\s+[^；;。\n]+，供后续(?:语句|步骤)使用|完成[^；;。\n]+所需的声明、参数填充或结果组装|开始列出当前实现使用的依赖|引入当前实现直接使用的依赖|开始定义这一机制共用的常量|更新\s+\S+，使后续读取获得当前值|定义\s+\S+，固定[^；;。\n]+使用的数据或接口形状|声明\s+\S+，保存[^；;。\n]+需要的字段|本文件与同包代码共享 service 包级状态|引入\s+\x60[^\x60]+\x60\s+中本文件需要的类型或函数|声明包级值\s+\x60[^\x60]+\x60，由后续调用方读取|保存\s+\x60[^\x60]+\x60\s+对应的配置、请求或结果值|定义\s+\x60[^\x60]+\x60\s+这个交接对象|开始\s+\x60[^\x60]+\x60\s+的执行范围|计算右侧并将结果保存到\s+\x60[^\x60]+\x60，供后续分支使用|调用\s+\x60[^\x60]+\x60\s+继续当前数据流|声明局部值\s+\x60[^\x60]+\x60，只在当前函数执行期间存在|将\s+\x60[^\x60]+\x60\s+更新为右侧结果|仅当\s+\x60[^\x60]+\x60\s+成立时执行该分支|按\s+\x60[^\x60]+\x60\s+遍历，每次处理一个当前对象|把\s+\x60[^\x60]+\x60\s+交还直接调用方|把\s+\x60[^\x60]+\x60\s+写入结果字段\s+\x60[^\x60]+\x60|结束\s+\x60[^\x60]+\x60\s+的当前执行|登记在当前函数返回前执行\s+\x60[^\x60]+\x60)\s*[。.]?\s*$)/u;
// Exact repository-observed fallback sentences, not a general semantic classifier.
export const RETIRED_FALLBACK_PHRASES = Object.freeze([
  ...sitePhrases(),
  "补全上一行开始的声明或表达式，使当前语义单元完整",
  "完成当前声明或表达式，并把结果留给紧邻的后续步骤",
  "结束当前分支并进入下一次循环",
  "承接当前符号的控制流与对象边界",
  "执行本步声明、赋值或调用，为下一行保留结果",
  "把当前结果交还给直接调用方",
  "记录或验证当前运行不变式",
  "检查当前分支前置条件，成立时执行内部处理",
  "接住上一条件未命中的分支",
  "进入受条件控制的重复处理",
  "结束当前循环并保留已经确定的状态",
  "声明一组会整体传递的状态字段",
  "结束当前调用，不再执行后续语句",
  "前一条件未成立时进入互斥的备用路径",
  "按操作类型、状态或错误类别选择互斥处理分支",
  "把当前 group、table、shard 或错误写入结构化日志",
  "把当前计数增减一，用于下一轮批次、轮询或重试判断",
  "跳过本轮剩余语句，从循环顶部重新判断条件",
  "结束当前循环或 switch，继续执行其后的语句",
  "持续执行直到显式返回或取消",
  "定义当前阶段的可调用入口",
  "只在该条件成立时进入此分支",
  "调用该函数推进当前阶段",
  "声明或填充当前步骤所需的数据",
  "前述条件不成立时进入替代分支",
  "把当前元素并入结果集合",
  "继续检查下一互斥条件",
  "开始声明当前文件直接使用的依赖",
  "把当前结果或错误交回直接调用方",
  "按当前值选择对应状态分支",
  "处理该枚举值对应的情况",
  "定义本阶段的可调用入口",
  "只在该条件成立时进入这个分支",
  "声明或填充当前步骤需要的数据",
  "把该结果立即交回直接调用方",
  "把当前结果追加到返回集合",
  "遍历当前集合中的每个目标",
  "按当前条件决定是否进入该成功、特例或错误分支",
  "结束或界定当前函数、类型或命名空间作用域",
  "结束上一层函数、分支、循环、类型或命名空间作用域",
  "把当前结果或错误交回直接调用方，并结束本次函数调用",
  "把当前状态或结果返回直接调用者",
  "完成当前声明或调用，将结果留给同一执行阶段",
  "把当前计算结果或错误原样交回直接调用方",
  "保存或计算本轮局部状态，供后续检查、请求或记账使用",
  "进入当前阶段的安全条件或失败分支",
  "检查当前条件，成立时进入这一分支",
  "调用下游 RPC、存储、文件系统或任务协作者推进当前阶段",
  "继续当前声明或控制结构，并保持数据交接顺序",
  "声明或保存 ``，供本段后续状态判断、所有权或结果传递使用",
  "结束当前函数，将状态或选择结果交回直接调用方",
  "声明并初始化当前阶段使用的局部状态、计数或对象引用",
  "更新当前状态，使后续读取获得新值",
  "更新当前对象、请求、进度或持久化字段，供下一阶段消费",
  "停止当前分支并把结果交回调用方",
  "声明当前类型成员或对外方法，固定其输入、输出或所有权语义",
  "遍历当前集合或持续执行后台循环，并在循环体内处理每个对象",
  "仅在括号中的状态条件成立时执行该分支",
  "完成当前声明或表达式，为相邻步骤提供所需状态",
  "仅在该条件成立时进入分支，避免在前置状态不满足时继续推进",
  "执行当前编码、数据库调用、迭代推进或结果写回",
  "调用当前阶段所需的构造、转换或系统接口",
  "声明当前状态机后续步骤会读取的字段、参数或接口",
  "按给定范围或条件重复处理当前对象",
  "进入当前类型、函数或控制块",
  "继续补齐跨物理行的函数签名、调用参数、条件或日志字段",
  "继续补全上一行的参数、条件或表达式",
  "结束当前分支，不再执行本函数后续动作",
  "把当前状态或对象交还直接调用方",
  "执行当前阶段的计算或调用",
  "调用 `成员函数()` 并把当前对象、参数或结果交给该成员函数",
  "把右侧计算结果写回当前对象、配额或任务账本",
  "保存 `当前成员`，供本范围后续条件、调用或直接消费者读取",
  "把右侧计算结果提交到当前字段、游标或输出状态",
  "继续列出当前构造、调用或聚合对象的参数",
  "把当前阶段的结果或状态返回给调用方",
  "遍历当前候选或持续执行本调度轮次",
  "声明后续函数共享或初始化的变量",
]);
const escapePattern = (text) => text.replace(/[.*+?^\u0024{}()|[\]\\]/g, (character) => "\\" + character);
const retiredFamilies =
  /(?:^|[；;])\s*(?:仅在条件 \x60[^\x60]+\x60 成立时进入该分支|检查 [^；;，\n]+，只在条件成立时进入该分支|声明 \x60[^\x60]+\x60，保存当前步骤的输入或中间结果|完成[^；;。\n]+所需的参数、状态或结果处理|处理[^；;。\n]+中的结果或状态)\s*[。.]?\s*$/u;
// These variable slots repeat source syntax without explaining its domain meaning.
const retiredSyntaxFamilies =
  /(?:^|[；;])\s*(?:把右侧调用的多个返回值分别保存为 [^\n。]+|按 [^\n。]+ 遍历或重试|结束当前调用，把 [^\n。]+ 交还直接调用方|执行或继续组装 [^\n。]+，把结果留在当前调用链|处理 select 或 switch 中的 [^\n。]+ 分支|调用 \x60[^\x60]+\x60：按当前参数创建后续步骤将持有的新对象)\s*[。.]?\s*$/u;
// Exact C++ migration frames observed in frozen-source explanations.
const retiredCppSyntaxFamilies =
  /(?:^|[；;])\s*(?:保存\s+[^；;。\n]+，作为当前对象或步骤的状态|调用\s+[^；;。\n]+\s+推进当前对象或刷新事务|仅当\s+[^；;。\n]+\s+成立时进入此分支|把\s+[^；;。\n]+\s+作为当前函数结果交回调用方|按\s+[^；;。\n]+\s+遍历当前集合|把\s+[^；;。\n]+\s+保存到\s+[^；;。\n]+，供本步骤后续使用)\s*[。.]?\s*$/u;
export const PLACEHOLDER_EXPLANATION = new RegExp(
  retiredPatterns.source +
    "|" +
    retiredFamilies.source +
    "|" +
    retiredSyntaxFamilies.source +
    "|" +
    retiredCppSyntaxFamilies.source +
    "|" +
    "(?:^|[；;])\\s*(?:" +
    RETIRED_FALLBACK_PHRASES.map(escapePattern).join("|") +
    "|定义数据或接口形状，服务于[^；;。\\n]+|声明[^；;。\\n]+需要保存的字段)\\s*[。.]?\\s*$",
  "u",
);

/** Check actual annotation clauses, including repeated comment delimiters left
 * by the retired writer. Callers must lex annotations first: source literals
 * are data, not explanations. Repeated annotation delimiters identify separate
 * writer-added clauses, unlike an ordinary explanatory sentence or quotation.
 * Detection never rewrites the input. */
export function hasPlaceholderExplanation(value) {
  const text = String(value ?? "");
  return (
    PLACEHOLDER_EXPLANATION.test(text) ||
    text.split(/\s+\/\/\s*|\s+#\s*/u).some((part) => PLACEHOLDER_EXPLANATION.test(part.trim()))
  );
}
