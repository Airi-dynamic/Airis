# 【DSL资源】原生图块与演示

这些输入补充正式文档中未必存在的类型与交互边界，与全部生产文档中的原始 DSL 一并进入统一检查库存。每个实例沿用框架渲染器与既有沙箱。

检查应同时覆盖鼠标和 iPad 触控操作；拖动、缩放与动画需要在实际交互中观察，静态画面不能代替这些行为。

# 集中检查的控件边界
~~~section 1
number: 1
key: inspection-controls
primary_symbol: none
topic: 集中检查的控件边界
context:
upstream:
打开原生图块检查页，先找到带有控件的图形。
overview:
分别点击详情、坐标和密集点位，沿多层原因展开；在内联应用的标题上切换整个应用的显示。
downstream:
回到相邻正文，比较只改变图内选择与折叠整块内容的两种操作。
~~~

~~~details 顶栏常显，补充说明按需阅读
这段说明默认折叠。点击顶栏，可以看到与主文分开的补充步骤。

1. 先阅读正文，确定当前步骤的输入。
2. 需要了解失败后的处理时，再展开这段说明，核对重试条件。
~~~

~~~quadrant 检查任务的两个示意维度
x-axis: 材料规模 · 小 → 大
y-axis: 交互密度 · 低 → 高
point overview: 浏览概览 [0.15, 0.25]
  @note: 坐标是检查材料的教学分类，不是性能测量。
point inspect: 精细检查 [0.35, 0.85]
point parallel: 并行浏览 [0.75, 0.55]
point detail_a: 靠近 A [0.48, 0.62]
point detail_b: 靠近 B [0.49, 0.63]
point detail_c: 靠近 C [0.50, 0.64]
point detail_d: 靠近 D [0.51, 0.65]
point detail_e: 靠近 E [0.52, 0.66]
point detail_f: 靠近 F [0.53, 0.67]
point detail_g: 靠近 G [0.54, 0.68]
~~~

~~~fishbone 页面交互失效时的调查方向
effect: 某项原生交互没有出现
cause input: 输入材料
  cause coverage: 当前材料没有对应语法
    @note: 先从类型筛选确认该原始块是否存在。
cause lifecycle: 内容生命周期
  cause shard: 分片尚未装载
  cause state: 旧状态恢复改变了显示条件
cause interaction: 输入方式
  cause pointer: 鼠标与触控的操作路径不同
~~~

~~~intervals 同一检查块的可见生命周期
unit: ms
object viewport: 可见区域
  0..120: 接近
  120..640: 可见
  640..900: 离开
object animation: 图块动画
  0..120: 待启动
  120..640: 运行
  640..900: 暂停
constraint activation: 进入可见区
  @at: 120
  @from: viewport
  @to: animation
~~~

~~~inline-app 点击计数
height: 120
---
<button id="count">已点击 0 次</button>
<script type="module">
  const button = document.querySelector("#count");
  let count = 0;
  button.onclick = () => { button.textContent = "已点击 " + ++count + " 次"; };
</script>
~~~
