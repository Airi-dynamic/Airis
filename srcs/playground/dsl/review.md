<!-- airi-review: {"version":2,"repo":".cache/site/playground/review-repository","before":"7a2c56b313f987b9f83549b028a60b776db71618","after":"55b818957c41fe43996da9a3afdd7ae122f4d98f","createdAt":"2026-10-27T02:35:58.484Z","scope":{"paths":["inspection.cpp"],"includeTests":false,"includeUntracked":false,"testRules":[],"context":["inspection.cpp"],"mode":"snapshots"},"files":[{"id":"a212e9795503fa4c","status":"M","oldPath":"inspection.cpp","newPath":"inspection.cpp","test":false,"explain":true,"events":[],"required":{"before":[2],"after":[2]},"requiredNotes":{"before":[2],"after":[2]},"before":{"hash":"943b9b09debc9a0759fa4911f79c8841e7ff7984fb5ca79385b8e5e6eb46d427","oid":"e7de3b2103658aefb8109de0f39f3279346e3483","mode":"100644","lines":3,"eol":{"style":"lf","finalNewline":true}},"after":{"hash":"b33285a1681a9c0b26b8949dd6dcbef4ea6ef08b19fe4e577ea690e1ad040ef4","oid":"a1d25b3aa670ff22d94ca8b3d74fae6ac08079e2","mode":"100644","lines":3,"eol":{"style":"lf","finalNewline":true}},"digests":{"before":["1ffe8c15"],"after":["8102eec0"]}}],"context":[{"path":"inspection.cpp","before":{"lines":3,"digests":["e997873a","1ffe8c15","d10b36aa"]},"after":{"lines":3,"digests":["e997873a","8102eec0","d10b36aa"]}}],"id":"38be4f5b5a5a2cde71036fabb272a41a6d8827f82ab28864a57b2d5a9ea328bd"} -->

~~~section title
title: 变更阅读与独立源码窗口
context: NO_NEED_TO_EXPLAIN
~~~

这份材料沿同一个原生 review 交付两个冻结版本，供比较行内差异、解释正文与独立源码窗口。版本和文件字节由上面的清单固定。

~~~section 1
number: 1
key: inspection-review-difference
primary_symbol: inspection_step
topic: 比较返回值发生变化的同一行
context:
upstream:
这次评审保留了同一个函数的旧版本和新版本。
overview:
对齐 inspection_step 的返回行，左侧直接返回输入，右侧在返回前加一。
downstream:
从这行差异转到下一节，单独查看修改后的函数。
~~~

先阅读两个版本的函数。输入参数和函数边界相同，变化集中在返回表达式；以下窗口同时保留两侧的真实行号。

~~~context
diff: inspection-increment
context:
external_entry:
从集中检查页进入三行受控源码。
upstream:
两个版本由随附 Git bundle 固定。
overview:
检查原生代码窗口、行内差异、说明和折叠。
downstream:
继续比较另一个类型或恢复被隐藏的块。
external_exit:
源码仅用于阅读，不执行。
~~~

~~~diff arithmetic
id: inspection-increment
title: 显式保存变更前后两侧
before: inspection.cpp:L1-L3
after: inspection.cpp:L1-L3
notes:
  - {side: before, file: inspection.cpp, line: 2, text: 原值直接返回。}
  - {side: after, file: inspection.cpp, line: 2, text: 返回值增加一，形成一处可观察的代码差异。}
@@ before
int inspection_step(int value) {
    return value;
}
@@ after
int inspection_step(int value) {
    return value + 1;
}
~~~

函数都接收一个整数。旧版本直接返回传入值，新版本在返回前加一；差异标记对应两侧的第二行。折叠、展开或切换代码视图后，两侧内容和说明仍应分别对应各自的版本。

~~~section 1
number: 2
key: inspection-review-source
primary_symbol: inspection_step
topic: 单独阅读修改后的完整函数
context:
upstream:
前一处差异已经定位到 after 一侧的第二行。
overview:
在独立源码窗口中打开同一版本的 inspection_step，连同参数和函数边界一起读。
downstream:
返回双栏比较时可以用相同的行号找到这一次修改。
~~~

下面只阅读修改后的三行函数。它与前面的 after 一侧来自相同文件和版本，可以比较源码窗口的展开、选择与复制行为。

~~~context
source-ref: inspection-source
context:
external_entry:
从集中检查页进入三行受控源码。
upstream:
两个版本由随附 Git bundle 固定。
overview:
检查原生代码窗口、行内差异、说明和折叠。
downstream:
继续比较另一个类型或恢复被隐藏的块。
external_exit:
源码仅用于阅读，不执行。
~~~

~~~source after
id: inspection-source
source: inspection.cpp:L1-L3
title: 同一版本的独立源码窗口
@@ after
int inspection_step(int value) {
    return value + 1;
}
~~~

第一行声明整数参数和返回类型，第二行计算并返回增加一步后的值，第三行结束函数。独立窗口保留这三行的顺序、缩进和换行；它的开合与选择不应改动前面差异窗口的状态。
