# 【图形范围检查】跨组关系与焦点

先使用可读和全图模式查看分组与跨组连线，再放大、滚动到图形边缘。移动到节点或关系标签时，对应关系与端点应能清楚辨认。

把键盘焦点停在一个节点，再用鼠标查看另一个关系；鼠标移开后仍应保留键盘关注的关系。通过详情按钮查看说明，再切换主题和字号，检查线端、标签和卡片是否仍对应。

~~~diagram topology
title: 请求从入口跨过三个处理区域
direction: right
group ingress: 入口与接收
  node gateway: 接收请求
    @port: 8080
    @shape: round
    @note: 对外接收与后台转交共用同一个入口。
  node auth: 核验身份
  node accept: 建立请求上下文
group execution: 计算与重试
  node worker: 执行工作
    @shape: rect
  node retry: 等待下一次尝试
  node join: 合并结果
group persistence: 持久化与回送
  node store: 保存结果
    @shape: cylinder
  node notify: 通知调用方
  node done: 请求结束
gateway -> auth: 身份信息
gateway --> worker: 已有上下文时直接转交
auth -> accept: 认证通过
accept => worker: 提交工作
worker --> retry: 暂时不可完成
retry -> worker: 到期再试
worker -> join: 执行结果
join -> store: 可持久化结果
store -> notify: 保存成功
notify -> done: 回送完成
done --> gateway: 后续请求
retry <-> store: 检查已有结果
~~~

~~~diagram statechart
title: 多个关系共享同一端点
direction: down
state idle: 等待请求
state queued: 请求已入队
state running: 正在执行
state waiting: 等待依赖
state complete: 已经完成
start -> idle
idle -> queued: 请求到达
queued => running: 获取执行资格
running --> waiting: 依赖尚未就绪
waiting -> running: 依赖完成
running -> complete: 执行成功
complete -> idle: 接收下一个请求
complete -> end
~~~
