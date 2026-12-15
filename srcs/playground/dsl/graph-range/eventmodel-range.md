# 【图形范围检查】事件模型的阶段与角色范围

此材料保留 48 个阶段与同一阶段的多条命令。沿角色行和阶段列阅读、远跳、聚焦关系、打开详情，再在全图和可读模式间切换。

~~~eventmodel 多阶段请求与同阶段命令
trigger trigger_1: 第 1 阶段 · 触发阅读
  @stage: 1
  @shape: circle
  @note: 首阶段保留原生说明与完整关系。
command command_1: 第 1 阶段 · 准备内容
  @stage: 1
event event_1: 第 1 阶段 · 内容已就绪
  @stage: 1
view view_1: 第 1 阶段 · 呈现结果
  @stage: 1
trigger trigger_2: 第 2 阶段 · 触发阅读
  @stage: 2
command command_2: 第 2 阶段 · 准备内容
  @stage: 2
event event_2: 第 2 阶段 · 内容已就绪
  @stage: 2
view view_2: 第 2 阶段 · 呈现结果
  @stage: 2
trigger trigger_3: 第 3 阶段 · 触发阅读
  @stage: 3
command command_3: 第 3 阶段 · 准备内容
  @stage: 3
event event_3: 第 3 阶段 · 内容已就绪
  @stage: 3
view view_3: 第 3 阶段 · 呈现结果
  @stage: 3
trigger trigger_4: 第 4 阶段 · 触发阅读
  @stage: 4
command command_4: 第 4 阶段 · 准备内容
  @stage: 4
event event_4: 第 4 阶段 · 内容已就绪
  @stage: 4
view view_4: 第 4 阶段 · 呈现结果
  @stage: 4
trigger trigger_5: 第 5 阶段 · 触发阅读
  @stage: 5
command command_5: 第 5 阶段 · 准备内容
  @stage: 5
event event_5: 第 5 阶段 · 内容已就绪
  @stage: 5
view view_5: 第 5 阶段 · 呈现结果
  @stage: 5
trigger trigger_6: 第 6 阶段 · 触发阅读
  @stage: 6
command command_6: 第 6 阶段 · 准备内容
  @stage: 6
event event_6: 第 6 阶段 · 内容已就绪
  @stage: 6
view view_6: 第 6 阶段 · 呈现结果
  @stage: 6
trigger trigger_7: 第 7 阶段 · 触发阅读
  @stage: 7
command command_7: 第 7 阶段 · 准备内容
  @stage: 7
event event_7: 第 7 阶段 · 内容已就绪
  @stage: 7
view view_7: 第 7 阶段 · 呈现结果
  @stage: 7
trigger trigger_8: 第 8 阶段 · 触发阅读
  @stage: 8
command command_8: 第 8 阶段 · 准备内容
  @stage: 8
event event_8: 第 8 阶段 · 内容已就绪
  @stage: 8
view view_8: 第 8 阶段 · 呈现结果
  @stage: 8
trigger trigger_9: 第 9 阶段 · 触发阅读
  @stage: 9
command command_9: 第 9 阶段 · 准备内容
  @stage: 9
event event_9: 第 9 阶段 · 内容已就绪
  @stage: 9
view view_9: 第 9 阶段 · 呈现结果
  @stage: 9
trigger trigger_10: 第 10 阶段 · 触发阅读
  @stage: 10
command command_10: 第 10 阶段 · 准备内容
  @stage: 10
event event_10: 第 10 阶段 · 内容已就绪
  @stage: 10
view view_10: 第 10 阶段 · 呈现结果
  @stage: 10
trigger trigger_11: 第 11 阶段 · 触发阅读
  @stage: 11
command command_11: 第 11 阶段 · 准备内容
  @stage: 11
event event_11: 第 11 阶段 · 内容已就绪
  @stage: 11
view view_11: 第 11 阶段 · 呈现结果
  @stage: 11
trigger trigger_12: 第 12 阶段 · 触发阅读
  @stage: 12
command command_12: 第 12 阶段 · 准备内容
  @stage: 12
event event_12: 第 12 阶段 · 内容已就绪
  @stage: 12
view view_12: 第 12 阶段 · 呈现结果
  @stage: 12
trigger trigger_13: 第 13 阶段 · 触发阅读
  @stage: 13
command command_13: 第 13 阶段 · 准备内容
  @stage: 13
event event_13: 第 13 阶段 · 内容已就绪
  @stage: 13
view view_13: 第 13 阶段 · 呈现结果
  @stage: 13
trigger trigger_14: 第 14 阶段 · 触发阅读
  @stage: 14
command command_14: 第 14 阶段 · 准备内容
  @stage: 14
event event_14: 第 14 阶段 · 内容已就绪
  @stage: 14
view view_14: 第 14 阶段 · 呈现结果
  @stage: 14
trigger trigger_15: 第 15 阶段 · 触发阅读
  @stage: 15
command command_15: 第 15 阶段 · 准备内容
  @stage: 15
event event_15: 第 15 阶段 · 内容已就绪
  @stage: 15
view view_15: 第 15 阶段 · 呈现结果
  @stage: 15
trigger trigger_16: 第 16 阶段 · 触发阅读
  @stage: 16
command command_16: 第 16 阶段 · 准备内容
  @stage: 16
event event_16: 第 16 阶段 · 内容已就绪
  @stage: 16
view view_16: 第 16 阶段 · 呈现结果
  @stage: 16
trigger trigger_17: 第 17 阶段 · 触发阅读
  @stage: 17
command command_17: 第 17 阶段 · 准备内容
  @stage: 17
event event_17: 第 17 阶段 · 内容已就绪
  @stage: 17
view view_17: 第 17 阶段 · 呈现结果
  @stage: 17
trigger trigger_18: 第 18 阶段 · 触发阅读
  @stage: 18
command command_18: 第 18 阶段 · 准备内容
  @stage: 18
event event_18: 第 18 阶段 · 内容已就绪
  @stage: 18
view view_18: 第 18 阶段 · 呈现结果
  @stage: 18
trigger trigger_19: 第 19 阶段 · 触发阅读
  @stage: 19
command command_19: 第 19 阶段 · 准备内容
  @stage: 19
event event_19: 第 19 阶段 · 内容已就绪
  @stage: 19
view view_19: 第 19 阶段 · 呈现结果
  @stage: 19
trigger trigger_20: 第 20 阶段 · 触发阅读
  @stage: 20
command command_20: 第 20 阶段 · 准备内容
  @stage: 20
event event_20: 第 20 阶段 · 内容已就绪
  @stage: 20
view view_20: 第 20 阶段 · 呈现结果
  @stage: 20
trigger trigger_21: 第 21 阶段 · 触发阅读
  @stage: 21
command command_21: 第 21 阶段 · 准备内容
  @stage: 21
event event_21: 第 21 阶段 · 内容已就绪
  @stage: 21
view view_21: 第 21 阶段 · 呈现结果
  @stage: 21
trigger trigger_22: 第 22 阶段 · 触发阅读
  @stage: 22
command command_22: 第 22 阶段 · 准备内容
  @stage: 22
event event_22: 第 22 阶段 · 内容已就绪
  @stage: 22
view view_22: 第 22 阶段 · 呈现结果
  @stage: 22
trigger trigger_23: 第 23 阶段 · 触发阅读
  @stage: 23
command command_23: 第 23 阶段 · 准备内容
  @stage: 23
event event_23: 第 23 阶段 · 内容已就绪
  @stage: 23
view view_23: 第 23 阶段 · 呈现结果
  @stage: 23
trigger trigger_24: 第 24 阶段 · 触发阅读
  @stage: 24
command command_24: 第 24 阶段 · 准备内容
  @stage: 24
event event_24: 第 24 阶段 · 内容已就绪
  @stage: 24
view view_24: 第 24 阶段 · 呈现结果
  @stage: 24
trigger trigger_25: 第 25 阶段 · 触发阅读
  @stage: 25
command command_25: 第 25 阶段 · 准备内容
  @stage: 25
event event_25: 第 25 阶段 · 内容已就绪
  @stage: 25
view view_25: 第 25 阶段 · 呈现结果
  @stage: 25
trigger trigger_26: 第 26 阶段 · 触发阅读
  @stage: 26
command command_26: 第 26 阶段 · 准备内容
  @stage: 26
event event_26: 第 26 阶段 · 内容已就绪
  @stage: 26
view view_26: 第 26 阶段 · 呈现结果
  @stage: 26
trigger trigger_27: 第 27 阶段 · 触发阅读
  @stage: 27
command command_27: 第 27 阶段 · 准备内容
  @stage: 27
event event_27: 第 27 阶段 · 内容已就绪
  @stage: 27
view view_27: 第 27 阶段 · 呈现结果
  @stage: 27
trigger trigger_28: 第 28 阶段 · 触发阅读
  @stage: 28
command command_28: 第 28 阶段 · 准备内容
  @stage: 28
event event_28: 第 28 阶段 · 内容已就绪
  @stage: 28
view view_28: 第 28 阶段 · 呈现结果
  @stage: 28
trigger trigger_29: 第 29 阶段 · 触发阅读
  @stage: 29
command command_29: 第 29 阶段 · 准备内容
  @stage: 29
event event_29: 第 29 阶段 · 内容已就绪
  @stage: 29
view view_29: 第 29 阶段 · 呈现结果
  @stage: 29
trigger trigger_30: 第 30 阶段 · 触发阅读
  @stage: 30
command command_30: 第 30 阶段 · 准备内容
  @stage: 30
event event_30: 第 30 阶段 · 内容已就绪
  @stage: 30
view view_30: 第 30 阶段 · 呈现结果
  @stage: 30
trigger trigger_31: 第 31 阶段 · 触发阅读
  @stage: 31
command command_31: 第 31 阶段 · 准备内容
  @stage: 31
event event_31: 第 31 阶段 · 内容已就绪
  @stage: 31
view view_31: 第 31 阶段 · 呈现结果
  @stage: 31
trigger trigger_32: 第 32 阶段 · 触发阅读
  @stage: 32
command command_32: 第 32 阶段 · 准备内容
  @stage: 32
event event_32: 第 32 阶段 · 内容已就绪
  @stage: 32
view view_32: 第 32 阶段 · 呈现结果
  @stage: 32
trigger trigger_33: 第 33 阶段 · 触发阅读
  @stage: 33
command command_33: 第 33 阶段 · 准备内容
  @stage: 33
event event_33: 第 33 阶段 · 内容已就绪
  @stage: 33
view view_33: 第 33 阶段 · 呈现结果
  @stage: 33
trigger trigger_34: 第 34 阶段 · 触发阅读
  @stage: 34
command command_34: 第 34 阶段 · 准备内容
  @stage: 34
event event_34: 第 34 阶段 · 内容已就绪
  @stage: 34
view view_34: 第 34 阶段 · 呈现结果
  @stage: 34
trigger trigger_35: 第 35 阶段 · 触发阅读
  @stage: 35
command command_35: 第 35 阶段 · 准备内容
  @stage: 35
event event_35: 第 35 阶段 · 内容已就绪
  @stage: 35
view view_35: 第 35 阶段 · 呈现结果
  @stage: 35
trigger trigger_36: 第 36 阶段 · 触发阅读
  @stage: 36
command command_36: 第 36 阶段 · 准备内容
  @stage: 36
event event_36: 第 36 阶段 · 内容已就绪
  @stage: 36
view view_36: 第 36 阶段 · 呈现结果
  @stage: 36
trigger trigger_37: 第 37 阶段 · 触发阅读
  @stage: 37
command command_37: 第 37 阶段 · 准备内容
  @stage: 37
event event_37: 第 37 阶段 · 内容已就绪
  @stage: 37
view view_37: 第 37 阶段 · 呈现结果
  @stage: 37
trigger trigger_38: 第 38 阶段 · 触发阅读
  @stage: 38
command command_38: 第 38 阶段 · 准备内容
  @stage: 38
event event_38: 第 38 阶段 · 内容已就绪
  @stage: 38
view view_38: 第 38 阶段 · 呈现结果
  @stage: 38
trigger trigger_39: 第 39 阶段 · 触发阅读
  @stage: 39
command command_39: 第 39 阶段 · 准备内容
  @stage: 39
event event_39: 第 39 阶段 · 内容已就绪
  @stage: 39
view view_39: 第 39 阶段 · 呈现结果
  @stage: 39
trigger trigger_40: 第 40 阶段 · 触发阅读
  @stage: 40
command command_40: 第 40 阶段 · 准备内容
  @stage: 40
event event_40: 第 40 阶段 · 内容已就绪
  @stage: 40
view view_40: 第 40 阶段 · 呈现结果
  @stage: 40
trigger trigger_41: 第 41 阶段 · 触发阅读
  @stage: 41
command command_41: 第 41 阶段 · 准备内容
  @stage: 41
event event_41: 第 41 阶段 · 内容已就绪
  @stage: 41
view view_41: 第 41 阶段 · 呈现结果
  @stage: 41
trigger trigger_42: 第 42 阶段 · 触发阅读
  @stage: 42
command command_42: 第 42 阶段 · 准备内容
  @stage: 42
event event_42: 第 42 阶段 · 内容已就绪
  @stage: 42
view view_42: 第 42 阶段 · 呈现结果
  @stage: 42
trigger trigger_43: 第 43 阶段 · 触发阅读
  @stage: 43
command command_43: 第 43 阶段 · 准备内容
  @stage: 43
event event_43: 第 43 阶段 · 内容已就绪
  @stage: 43
view view_43: 第 43 阶段 · 呈现结果
  @stage: 43
trigger trigger_44: 第 44 阶段 · 触发阅读
  @stage: 44
command command_44: 第 44 阶段 · 准备内容
  @stage: 44
event event_44: 第 44 阶段 · 内容已就绪
  @stage: 44
view view_44: 第 44 阶段 · 呈现结果
  @stage: 44
trigger trigger_45: 第 45 阶段 · 触发阅读
  @stage: 45
command command_45: 第 45 阶段 · 准备内容
  @stage: 45
event event_45: 第 45 阶段 · 内容已就绪
  @stage: 45
view view_45: 第 45 阶段 · 呈现结果
  @stage: 45
trigger trigger_46: 第 46 阶段 · 触发阅读
  @stage: 46
command command_46: 第 46 阶段 · 准备内容
  @stage: 46
event event_46: 第 46 阶段 · 内容已就绪
  @stage: 46
view view_46: 第 46 阶段 · 呈现结果
  @stage: 46
trigger trigger_47: 第 47 阶段 · 触发阅读
  @stage: 47
command command_47: 第 47 阶段 · 准备内容
  @stage: 47
event event_47: 第 47 阶段 · 内容已就绪
  @stage: 47
view view_47: 第 47 阶段 · 呈现结果
  @stage: 47
trigger trigger_48: 第 48 阶段 · 触发阅读
  @stage: 48
command command_48: 第 48 阶段 · 准备内容
  @stage: 48
event event_48: 第 48 阶段 · 内容已就绪
  @stage: 48
view view_48: 第 48 阶段 · 呈现结果
  @stage: 48
command extra_1: 阶段 24 的补充命令 1
  @stage: 24
command extra_2: 阶段 24 的补充命令 2
  @stage: 24
command extra_3: 阶段 24 的补充命令 3
  @stage: 24
command extra_4: 阶段 24 的补充命令 4
  @stage: 24
command extra_5: 阶段 24 的补充命令 5
  @stage: 24
command extra_6: 阶段 24 的补充命令 6
  @stage: 24
command extra_7: 阶段 24 的补充命令 7
  @stage: 24
command extra_8: 阶段 24 的补充命令 8
  @stage: 24
command extra_9: 阶段 24 的补充命令 9
  @stage: 24
command extra_10: 阶段 24 的补充命令 10
  @stage: 24
command extra_11: 阶段 24 的补充命令 11
  @stage: 24
command extra_12: 阶段 24 的补充命令 12
  @stage: 24
command extra_13: 阶段 24 的补充命令 13
  @stage: 24
command extra_14: 阶段 24 的补充命令 14
  @stage: 24
command extra_15: 阶段 24 的补充命令 15
  @stage: 24
command extra_16: 阶段 24 的补充命令 16
  @stage: 24
command extra_17: 阶段 24 的补充命令 17
  @stage: 24
command extra_18: 阶段 24 的补充命令 18
  @stage: 24
command extra_19: 阶段 24 的补充命令 19
  @stage: 24
command extra_20: 阶段 24 的补充命令 20
  @stage: 24
command extra_21: 阶段 24 的补充命令 21
  @stage: 24
command extra_22: 阶段 24 的补充命令 22
  @stage: 24
command extra_23: 阶段 24 的补充命令 23
  @stage: 24
command extra_24: 阶段 24 的补充命令 24
  @stage: 24
command extra_25: 阶段 24 的补充命令 25
  @stage: 24
command extra_26: 阶段 24 的补充命令 26
  @stage: 24
command extra_27: 阶段 24 的补充命令 27
  @stage: 24
command extra_28: 阶段 24 的补充命令 28
  @stage: 24
command extra_29: 阶段 24 的补充命令 29
  @stage: 24
command extra_30: 阶段 24 的补充命令 30
  @stage: 24
command extra_31: 阶段 24 的补充命令 31
  @stage: 24
command extra_32: 阶段 24 的补充命令 32
  @stage: 24
command extra_33: 阶段 24 的补充命令 33
  @stage: 24
command extra_34: 阶段 24 的补充命令 34
  @stage: 24
command extra_35: 阶段 24 的补充命令 35
  @stage: 24
command extra_36: 阶段 24 的补充命令 36
  @stage: 24
command extra_37: 阶段 24 的补充命令 37
  @stage: 24
command extra_38: 阶段 24 的补充命令 38
  @stage: 24
command extra_39: 阶段 24 的补充命令 39
  @stage: 24
command extra_40: 阶段 24 的补充命令 40
  @stage: 24
  @shape: diamond
  @note: 同角色末项仍可搜索、聚焦和查看说明。

trigger_1 -> command_1: 交付阶段 1 的请求
command_1 => event_1: 完成阶段 1 的准备
event_1 -> view_1: 交付阶段 1 的结果
view_1 --> trigger_2: 进入阶段 2
trigger_2 -> command_2: 交付阶段 2 的请求
command_2 => event_2: 完成阶段 2 的准备
event_2 -> view_2: 交付阶段 2 的结果
view_2 --> trigger_3: 进入阶段 3
trigger_3 -> command_3: 交付阶段 3 的请求
command_3 => event_3: 完成阶段 3 的准备
event_3 -> view_3: 交付阶段 3 的结果
view_3 --> trigger_4: 进入阶段 4
trigger_4 -> command_4: 交付阶段 4 的请求
command_4 => event_4: 完成阶段 4 的准备
event_4 -> view_4: 交付阶段 4 的结果
view_4 --> trigger_5: 进入阶段 5
trigger_5 -> command_5: 交付阶段 5 的请求
command_5 => event_5: 完成阶段 5 的准备
event_5 -> view_5: 交付阶段 5 的结果
view_5 --> trigger_6: 进入阶段 6
trigger_6 -> command_6: 交付阶段 6 的请求
command_6 => event_6: 完成阶段 6 的准备
event_6 -> view_6: 交付阶段 6 的结果
view_6 --> trigger_7: 进入阶段 7
trigger_7 -> command_7: 交付阶段 7 的请求
command_7 => event_7: 完成阶段 7 的准备
event_7 -> view_7: 交付阶段 7 的结果
view_7 --> trigger_8: 进入阶段 8
trigger_8 -> command_8: 交付阶段 8 的请求
command_8 => event_8: 完成阶段 8 的准备
event_8 -> view_8: 交付阶段 8 的结果
view_8 --> trigger_9: 进入阶段 9
trigger_9 -> command_9: 交付阶段 9 的请求
command_9 => event_9: 完成阶段 9 的准备
event_9 -> view_9: 交付阶段 9 的结果
view_9 --> trigger_10: 进入阶段 10
trigger_10 -> command_10: 交付阶段 10 的请求
command_10 => event_10: 完成阶段 10 的准备
event_10 -> view_10: 交付阶段 10 的结果
view_10 --> trigger_11: 进入阶段 11
trigger_11 -> command_11: 交付阶段 11 的请求
command_11 => event_11: 完成阶段 11 的准备
event_11 -> view_11: 交付阶段 11 的结果
view_11 --> trigger_12: 进入阶段 12
trigger_12 -> command_12: 交付阶段 12 的请求
command_12 => event_12: 完成阶段 12 的准备
event_12 -> view_12: 交付阶段 12 的结果
view_12 --> trigger_13: 进入阶段 13
trigger_13 -> command_13: 交付阶段 13 的请求
command_13 => event_13: 完成阶段 13 的准备
event_13 -> view_13: 交付阶段 13 的结果
view_13 --> trigger_14: 进入阶段 14
trigger_14 -> command_14: 交付阶段 14 的请求
command_14 => event_14: 完成阶段 14 的准备
event_14 -> view_14: 交付阶段 14 的结果
view_14 --> trigger_15: 进入阶段 15
trigger_15 -> command_15: 交付阶段 15 的请求
command_15 => event_15: 完成阶段 15 的准备
event_15 -> view_15: 交付阶段 15 的结果
view_15 --> trigger_16: 进入阶段 16
trigger_16 -> command_16: 交付阶段 16 的请求
command_16 => event_16: 完成阶段 16 的准备
event_16 -> view_16: 交付阶段 16 的结果
view_16 --> trigger_17: 进入阶段 17
trigger_17 -> command_17: 交付阶段 17 的请求
command_17 => event_17: 完成阶段 17 的准备
event_17 -> view_17: 交付阶段 17 的结果
view_17 --> trigger_18: 进入阶段 18
trigger_18 -> command_18: 交付阶段 18 的请求
command_18 => event_18: 完成阶段 18 的准备
event_18 -> view_18: 交付阶段 18 的结果
view_18 --> trigger_19: 进入阶段 19
trigger_19 -> command_19: 交付阶段 19 的请求
command_19 => event_19: 完成阶段 19 的准备
event_19 -> view_19: 交付阶段 19 的结果
view_19 --> trigger_20: 进入阶段 20
trigger_20 -> command_20: 交付阶段 20 的请求
command_20 => event_20: 完成阶段 20 的准备
event_20 -> view_20: 交付阶段 20 的结果
view_20 --> trigger_21: 进入阶段 21
trigger_21 -> command_21: 交付阶段 21 的请求
command_21 => event_21: 完成阶段 21 的准备
event_21 -> view_21: 交付阶段 21 的结果
view_21 --> trigger_22: 进入阶段 22
trigger_22 -> command_22: 交付阶段 22 的请求
command_22 => event_22: 完成阶段 22 的准备
event_22 -> view_22: 交付阶段 22 的结果
view_22 --> trigger_23: 进入阶段 23
trigger_23 -> command_23: 交付阶段 23 的请求
command_23 => event_23: 完成阶段 23 的准备
event_23 -> view_23: 交付阶段 23 的结果
view_23 --> trigger_24: 进入阶段 24
trigger_24 -> command_24: 交付阶段 24 的请求
command_24 => event_24: 完成阶段 24 的准备
event_24 -> view_24: 交付阶段 24 的结果
view_24 --> trigger_25: 进入阶段 25
trigger_25 -> command_25: 交付阶段 25 的请求
command_25 => event_25: 完成阶段 25 的准备
event_25 -> view_25: 交付阶段 25 的结果
view_25 --> trigger_26: 进入阶段 26
trigger_26 -> command_26: 交付阶段 26 的请求
command_26 => event_26: 完成阶段 26 的准备
event_26 -> view_26: 交付阶段 26 的结果
view_26 --> trigger_27: 进入阶段 27
trigger_27 -> command_27: 交付阶段 27 的请求
command_27 => event_27: 完成阶段 27 的准备
event_27 -> view_27: 交付阶段 27 的结果
view_27 --> trigger_28: 进入阶段 28
trigger_28 -> command_28: 交付阶段 28 的请求
command_28 => event_28: 完成阶段 28 的准备
event_28 -> view_28: 交付阶段 28 的结果
view_28 --> trigger_29: 进入阶段 29
trigger_29 -> command_29: 交付阶段 29 的请求
command_29 => event_29: 完成阶段 29 的准备
event_29 -> view_29: 交付阶段 29 的结果
view_29 --> trigger_30: 进入阶段 30
trigger_30 -> command_30: 交付阶段 30 的请求
command_30 => event_30: 完成阶段 30 的准备
event_30 -> view_30: 交付阶段 30 的结果
view_30 --> trigger_31: 进入阶段 31
trigger_31 -> command_31: 交付阶段 31 的请求
command_31 => event_31: 完成阶段 31 的准备
event_31 -> view_31: 交付阶段 31 的结果
view_31 --> trigger_32: 进入阶段 32
trigger_32 -> command_32: 交付阶段 32 的请求
command_32 => event_32: 完成阶段 32 的准备
event_32 -> view_32: 交付阶段 32 的结果
view_32 --> trigger_33: 进入阶段 33
trigger_33 -> command_33: 交付阶段 33 的请求
command_33 => event_33: 完成阶段 33 的准备
event_33 -> view_33: 交付阶段 33 的结果
view_33 --> trigger_34: 进入阶段 34
trigger_34 -> command_34: 交付阶段 34 的请求
command_34 => event_34: 完成阶段 34 的准备
event_34 -> view_34: 交付阶段 34 的结果
view_34 --> trigger_35: 进入阶段 35
trigger_35 -> command_35: 交付阶段 35 的请求
command_35 => event_35: 完成阶段 35 的准备
event_35 -> view_35: 交付阶段 35 的结果
view_35 --> trigger_36: 进入阶段 36
trigger_36 -> command_36: 交付阶段 36 的请求
command_36 => event_36: 完成阶段 36 的准备
event_36 -> view_36: 交付阶段 36 的结果
view_36 --> trigger_37: 进入阶段 37
trigger_37 -> command_37: 交付阶段 37 的请求
command_37 => event_37: 完成阶段 37 的准备
event_37 -> view_37: 交付阶段 37 的结果
view_37 --> trigger_38: 进入阶段 38
trigger_38 -> command_38: 交付阶段 38 的请求
command_38 => event_38: 完成阶段 38 的准备
event_38 -> view_38: 交付阶段 38 的结果
view_38 --> trigger_39: 进入阶段 39
trigger_39 -> command_39: 交付阶段 39 的请求
command_39 => event_39: 完成阶段 39 的准备
event_39 -> view_39: 交付阶段 39 的结果
view_39 --> trigger_40: 进入阶段 40
trigger_40 -> command_40: 交付阶段 40 的请求
command_40 => event_40: 完成阶段 40 的准备
event_40 -> view_40: 交付阶段 40 的结果
view_40 --> trigger_41: 进入阶段 41
trigger_41 -> command_41: 交付阶段 41 的请求
command_41 => event_41: 完成阶段 41 的准备
event_41 -> view_41: 交付阶段 41 的结果
view_41 --> trigger_42: 进入阶段 42
trigger_42 -> command_42: 交付阶段 42 的请求
command_42 => event_42: 完成阶段 42 的准备
event_42 -> view_42: 交付阶段 42 的结果
view_42 --> trigger_43: 进入阶段 43
trigger_43 -> command_43: 交付阶段 43 的请求
command_43 => event_43: 完成阶段 43 的准备
event_43 -> view_43: 交付阶段 43 的结果
view_43 --> trigger_44: 进入阶段 44
trigger_44 -> command_44: 交付阶段 44 的请求
command_44 => event_44: 完成阶段 44 的准备
event_44 -> view_44: 交付阶段 44 的结果
view_44 --> trigger_45: 进入阶段 45
trigger_45 -> command_45: 交付阶段 45 的请求
command_45 => event_45: 完成阶段 45 的准备
event_45 -> view_45: 交付阶段 45 的结果
view_45 --> trigger_46: 进入阶段 46
trigger_46 -> command_46: 交付阶段 46 的请求
command_46 => event_46: 完成阶段 46 的准备
event_46 -> view_46: 交付阶段 46 的结果
view_46 --> trigger_47: 进入阶段 47
trigger_47 -> command_47: 交付阶段 47 的请求
command_47 => event_47: 完成阶段 47 的准备
event_47 -> view_47: 交付阶段 47 的结果
view_47 --> trigger_48: 进入阶段 48
trigger_48 -> command_48: 交付阶段 48 的请求
command_48 => event_48: 完成阶段 48 的准备
event_48 -> view_48: 交付阶段 48 的结果
trigger_24 -> extra_1: 分配补充命令 1
extra_1 -> event_24: 收回补充结果 1
trigger_24 -> extra_2: 分配补充命令 2
extra_2 -> event_24: 收回补充结果 2
trigger_24 -> extra_3: 分配补充命令 3
extra_3 -> event_24: 收回补充结果 3
trigger_24 -> extra_4: 分配补充命令 4
extra_4 -> event_24: 收回补充结果 4
trigger_24 -> extra_5: 分配补充命令 5
extra_5 -> event_24: 收回补充结果 5
trigger_24 -> extra_6: 分配补充命令 6
extra_6 -> event_24: 收回补充结果 6
trigger_24 -> extra_7: 分配补充命令 7
extra_7 -> event_24: 收回补充结果 7
trigger_24 -> extra_8: 分配补充命令 8
extra_8 -> event_24: 收回补充结果 8
trigger_24 -> extra_9: 分配补充命令 9
extra_9 -> event_24: 收回补充结果 9
trigger_24 -> extra_10: 分配补充命令 10
extra_10 -> event_24: 收回补充结果 10
trigger_24 -> extra_11: 分配补充命令 11
extra_11 -> event_24: 收回补充结果 11
trigger_24 -> extra_12: 分配补充命令 12
extra_12 -> event_24: 收回补充结果 12
trigger_24 -> extra_13: 分配补充命令 13
extra_13 -> event_24: 收回补充结果 13
trigger_24 -> extra_14: 分配补充命令 14
extra_14 -> event_24: 收回补充结果 14
trigger_24 -> extra_15: 分配补充命令 15
extra_15 -> event_24: 收回补充结果 15
trigger_24 -> extra_16: 分配补充命令 16
extra_16 -> event_24: 收回补充结果 16
trigger_24 -> extra_17: 分配补充命令 17
extra_17 -> event_24: 收回补充结果 17
trigger_24 -> extra_18: 分配补充命令 18
extra_18 -> event_24: 收回补充结果 18
trigger_24 -> extra_19: 分配补充命令 19
extra_19 -> event_24: 收回补充结果 19
trigger_24 -> extra_20: 分配补充命令 20
extra_20 -> event_24: 收回补充结果 20
trigger_24 -> extra_21: 分配补充命令 21
extra_21 -> event_24: 收回补充结果 21
trigger_24 -> extra_22: 分配补充命令 22
extra_22 -> event_24: 收回补充结果 22
trigger_24 -> extra_23: 分配补充命令 23
extra_23 -> event_24: 收回补充结果 23
trigger_24 -> extra_24: 分配补充命令 24
extra_24 -> event_24: 收回补充结果 24
trigger_24 -> extra_25: 分配补充命令 25
extra_25 -> event_24: 收回补充结果 25
trigger_24 -> extra_26: 分配补充命令 26
extra_26 -> event_24: 收回补充结果 26
trigger_24 -> extra_27: 分配补充命令 27
extra_27 -> event_24: 收回补充结果 27
trigger_24 -> extra_28: 分配补充命令 28
extra_28 -> event_24: 收回补充结果 28
trigger_24 -> extra_29: 分配补充命令 29
extra_29 -> event_24: 收回补充结果 29
trigger_24 -> extra_30: 分配补充命令 30
extra_30 -> event_24: 收回补充结果 30
trigger_24 -> extra_31: 分配补充命令 31
extra_31 -> event_24: 收回补充结果 31
trigger_24 -> extra_32: 分配补充命令 32
extra_32 -> event_24: 收回补充结果 32
trigger_24 -> extra_33: 分配补充命令 33
extra_33 -> event_24: 收回补充结果 33
trigger_24 -> extra_34: 分配补充命令 34
extra_34 -> event_24: 收回补充结果 34
trigger_24 -> extra_35: 分配补充命令 35
extra_35 -> event_24: 收回补充结果 35
trigger_24 -> extra_36: 分配补充命令 36
extra_36 -> event_24: 收回补充结果 36
trigger_24 -> extra_37: 分配补充命令 37
extra_37 -> event_24: 收回补充结果 37
trigger_24 -> extra_38: 分配补充命令 38
extra_38 -> event_24: 收回补充结果 38
trigger_24 -> extra_39: 分配补充命令 39
extra_39 -> event_24: 收回补充结果 39
trigger_24 -> extra_40: 分配补充命令 40
extra_40 -> event_24: 收回补充结果 40
~~~
