# 【DSL资源】状态、结构与数据检查

依次查看层级展开、详情、指针高亮和键盘焦点。切换主题与字号，检查标签、连线和数值是否仍然对应。以下图块用不同方式表示同一检查过程，便于比较跨类型的阅读与操作。

~~~bytelayout 检查记录的字段边界
mode bytes
field 0 4 标识 => ID
field 4 2 类型 => 22
field 6 1 状态 => 隐藏
field 7 1 保留位 => 0
total 8 byte
~~~

~~~calltree 一次检查决定的提交过程
读取当前检查记录
  捕获固定进度根
    查找原始成员
    准备正文与目录
  提交新的阅读范围
  保存检查范围
~~~

~~~eventmodel 从输入到可读结果
trigger hide: 点击隐藏
command persist: 保存该块的决定
  @stage: 1
event saved: 新进度根已可读取
  @stage: 2
command prepare: 准备新的阅读范围
  @stage: 3
view display: 正文、目录与检查状态
  @stage: 4
hide -> persist
persist -> saved
saved -> prepare
prepare -> display: 完整准备后提交
~~~

~~~filetree 检查资源的组成
dir srcs/playground/ : 开发检查材料
  dir dsl/ : 原始图块与交互资源
    file catalog.md : 图形与 Demo
    file reader-models.md : 状态、结构与数据图块
  dir framework/ : 阅读器材料
    file continuous-document.md : 连续正文
~~~

~~~scale 八项检查的进度
axis 已完成的检查项（0..8）
domain 0 8
scale linear
edge 0 尚未开始
mark 4 已完成一半
edge 8 全部完成
span 0 4 待继续确认
span 4 8 已通过当前阶段
~~~

~~~mathmatrix 两个独立位置的映射
mat A 2×2: 保持位置的矩阵
  row 1 | 0 => 第一个位置
  ! row 0 | 1 => 第二个位置
op ·
mat X 2×1: 输入位置
  row x0
  row x1
op =
mat Y 2×1: 输出位置
  row y0
  row y1
> - 两个输入位置各自保留自己的对应关系。
> - 查看高亮行、维度、运算符与行尾说明的对齐。
~~~

~~~table 不同阅读范围的状态
corner 范围
cols 正文 | 目录 | 检查决定
row 首屏 | 可读 | 可定位 | 保留
row 远处 | 按需准备 | 按需读取 | 同一身份
row 已隐藏 | 暂不呈现 | 按自有行处理 | 可以恢复
~~~

~~~ownership 两个标签页的独立进度与共用资源
tree 标签页甲
object: 当前检查 -> 进度根甲
  shared: 原始块与正文资源
tree 标签页乙
object: 当前检查 -> 进度根乙
  shared: 原始块与正文资源
~~~

~~~structure 检查页面中的参与者
object page: 检查页面
  object panel: 检查控件
    port hide: 隐藏
    port restore: 恢复
  object progress: 私有进度
    member root: 固定进度根
  object reader: 阅读器
    port project: 准备并提交
channel hide --> progress: 保存隐藏决定
channel restore --> progress: 保存恢复决定
channel progress --> project: 读取固定进度根
~~~

~~~sequence 检查控件与阅读器的协作
lane controls: 检查控件
lane state: 私有进度
lane reader: 阅读器
controls => state: 保存当前块的决定
state => controls: 返回新的固定根
controls => reader: 请求新的阅读范围
reader: 准备文字、几何和交互
reader => controls: 提交完成
~~~

~~~chronology 检查决定与历史往返
T0: 首屏已可读取
? 隐藏当前块
  T1: 保存决定并更新阅读范围
? 从回收站恢复
  T2: 保存恢复决定并定位原始成员
? 返回旧阅读位置
  T3: 使用最新永久进度呈现正文
~~~
