# 【图形范围检查】平面向量的旋转

保持坐标轴不动，把向量绕原点逆时针旋转九十度。

```mathmatrix 旋转矩阵交换坐标并改变一个符号
mat R 2×2: 旋转矩阵
  @source: geometry/rotate.cpp:L12-L15 — 函数 rotate 将点 (x, y) 映射到 (-y, x)
  ! row 0 | -1 => 新横坐标取纵坐标的相反数
  row 1 | 0 => 新纵坐标取原横坐标
op ·
mat V 2×1: 原向量
  row 3
  row 4
op =
mat W 2×1: 旋转后的向量
  row -4
  row 3
> - 两个向量的长度都是 5。
> - 顺时针旋转九十度可恢复原向量。
```
