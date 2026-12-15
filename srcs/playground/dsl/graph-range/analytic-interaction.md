# 【图形范围检查】分析图的原生交互

使用图内缩放、可读与全图模式查看下列图形；聚焦节点、关系和详情，再改变字号，观察文字、连线与高亮是否仍对应同一内容。

# 分析图的细节、关系和缩放
~~~section 1
number: 1
key: graph-analytic-controls
primary_symbol: none
topic: 分析图的细节、关系和缩放
context:
upstream:
在分析图上选择一个点或一条关系。
overview:
展开相邻点位，切换缩放，并在时序或原因图中查看选择的对象。
downstream:
回到总览，确认选择所在的位置和相连的对象。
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

~~~eventmodel 请求进入可读画面的过程
trigger request: 发起阅读请求
  @stage: 0
  @note: 图元保留键盘焦点与原生详情。
command prepare: 准备目标附近的内容
  @stage: 1
command cancel: 接收新的用户操作
  @stage: 1
event ready: 目标已经可读
  @stage: 2
view reading: 呈现同一阅读位置
  @stage: 3
request -> prepare: 交付阅读地址
prepare => ready: 提交完整目标
request --> cancel: 请求被新操作取代
cancel -> prepare: 使用新的阅读地址
ready -> reading: 显示文字和关系
  @note: 聚焦这条关系，再检查两端高亮。
~~~

~~~scale 阅读材料中的阶段位置
axis 阅读阶段序号
domain 0 12
scale linear
edge 0 起点
mark 2 前文
mark 3 邻近标注 A
mark 3.1 邻近标注 B
mark 3.2 邻近标注 C
! mark 6 当前阅读区域
mark 8 后文
mark 11 末段
edge 12 终点
span 1 7 前半段范围
span 5 11 交叉覆盖的范围
> 阶段序号只表达此材料的坐标，不表示实测耗时。
~~~

宽图可以在图内连续横向阅读；检查开头、中间和第 128 组，以及末组的详情。深层原因保留 64 级父子关系，用全图与可读模式检查所有层级的连接和原文。

~~~fishbone 连续分组的原因与子原因
effect: 全部检查结果已经汇集
cause wide_1: 第 1 组处理
  cause input_1: 第 1 组接收输入
    cause normalize_1: 第 1 组归一内容
  cause output_1: 第 1 组交付结果
cause wide_2: 第 2 组处理
  cause input_2: 第 2 组接收输入
    cause normalize_2: 第 2 组归一内容
  cause output_2: 第 2 组交付结果
cause wide_3: 第 3 组处理
  cause input_3: 第 3 组接收输入
    cause normalize_3: 第 3 组归一内容
  cause output_3: 第 3 组交付结果
cause wide_4: 第 4 组处理
  cause input_4: 第 4 组接收输入
    cause normalize_4: 第 4 组归一内容
  cause output_4: 第 4 组交付结果
cause wide_5: 第 5 组处理
  cause input_5: 第 5 组接收输入
    cause normalize_5: 第 5 组归一内容
  cause output_5: 第 5 组交付结果
cause wide_6: 第 6 组处理
  cause input_6: 第 6 组接收输入
    cause normalize_6: 第 6 组归一内容
  cause output_6: 第 6 组交付结果
cause wide_7: 第 7 组处理
  cause input_7: 第 7 组接收输入
    cause normalize_7: 第 7 组归一内容
  cause output_7: 第 7 组交付结果
cause wide_8: 第 8 组处理
  cause input_8: 第 8 组接收输入
    cause normalize_8: 第 8 组归一内容
  cause output_8: 第 8 组交付结果
cause wide_9: 第 9 组处理
  cause input_9: 第 9 组接收输入
    cause normalize_9: 第 9 组归一内容
  cause output_9: 第 9 组交付结果
cause wide_10: 第 10 组处理
  cause input_10: 第 10 组接收输入
    cause normalize_10: 第 10 组归一内容
  cause output_10: 第 10 组交付结果
cause wide_11: 第 11 组处理
  cause input_11: 第 11 组接收输入
    cause normalize_11: 第 11 组归一内容
  cause output_11: 第 11 组交付结果
cause wide_12: 第 12 组处理
  cause input_12: 第 12 组接收输入
    cause normalize_12: 第 12 组归一内容
  cause output_12: 第 12 组交付结果
cause wide_13: 第 13 组处理
  cause input_13: 第 13 组接收输入
    cause normalize_13: 第 13 组归一内容
  cause output_13: 第 13 组交付结果
cause wide_14: 第 14 组处理
  cause input_14: 第 14 组接收输入
    cause normalize_14: 第 14 组归一内容
  cause output_14: 第 14 组交付结果
cause wide_15: 第 15 组处理
  cause input_15: 第 15 组接收输入
    cause normalize_15: 第 15 组归一内容
  cause output_15: 第 15 组交付结果
cause wide_16: 第 16 组处理
  cause input_16: 第 16 组接收输入
    cause normalize_16: 第 16 组归一内容
  cause output_16: 第 16 组交付结果
cause wide_17: 第 17 组处理
  cause input_17: 第 17 组接收输入
    cause normalize_17: 第 17 组归一内容
  cause output_17: 第 17 组交付结果
cause wide_18: 第 18 组处理
  cause input_18: 第 18 组接收输入
    cause normalize_18: 第 18 组归一内容
  cause output_18: 第 18 组交付结果
cause wide_19: 第 19 组处理
  cause input_19: 第 19 组接收输入
    cause normalize_19: 第 19 组归一内容
  cause output_19: 第 19 组交付结果
cause wide_20: 第 20 组处理
  cause input_20: 第 20 组接收输入
    cause normalize_20: 第 20 组归一内容
  cause output_20: 第 20 组交付结果
cause wide_21: 第 21 组处理
  cause input_21: 第 21 组接收输入
    cause normalize_21: 第 21 组归一内容
  cause output_21: 第 21 组交付结果
cause wide_22: 第 22 组处理
  cause input_22: 第 22 组接收输入
    cause normalize_22: 第 22 组归一内容
  cause output_22: 第 22 组交付结果
cause wide_23: 第 23 组处理
  cause input_23: 第 23 组接收输入
    cause normalize_23: 第 23 组归一内容
  cause output_23: 第 23 组交付结果
cause wide_24: 第 24 组处理
  cause input_24: 第 24 组接收输入
    cause normalize_24: 第 24 组归一内容
  cause output_24: 第 24 组交付结果
cause wide_25: 第 25 组处理
  cause input_25: 第 25 组接收输入
    cause normalize_25: 第 25 组归一内容
  cause output_25: 第 25 组交付结果
cause wide_26: 第 26 组处理
  cause input_26: 第 26 组接收输入
    cause normalize_26: 第 26 组归一内容
  cause output_26: 第 26 组交付结果
cause wide_27: 第 27 组处理
  cause input_27: 第 27 组接收输入
    cause normalize_27: 第 27 组归一内容
  cause output_27: 第 27 组交付结果
cause wide_28: 第 28 组处理
  cause input_28: 第 28 组接收输入
    cause normalize_28: 第 28 组归一内容
  cause output_28: 第 28 组交付结果
cause wide_29: 第 29 组处理
  cause input_29: 第 29 组接收输入
    cause normalize_29: 第 29 组归一内容
  cause output_29: 第 29 组交付结果
cause wide_30: 第 30 组处理
  cause input_30: 第 30 组接收输入
    cause normalize_30: 第 30 组归一内容
  cause output_30: 第 30 组交付结果
cause wide_31: 第 31 组处理
  cause input_31: 第 31 组接收输入
    cause normalize_31: 第 31 组归一内容
  cause output_31: 第 31 组交付结果
cause wide_32: 第 32 组处理
  cause input_32: 第 32 组接收输入
    cause normalize_32: 第 32 组归一内容
  cause output_32: 第 32 组交付结果
cause wide_33: 第 33 组处理
  cause input_33: 第 33 组接收输入
    cause normalize_33: 第 33 组归一内容
  cause output_33: 第 33 组交付结果
cause wide_34: 第 34 组处理
  cause input_34: 第 34 组接收输入
    cause normalize_34: 第 34 组归一内容
  cause output_34: 第 34 组交付结果
cause wide_35: 第 35 组处理
  cause input_35: 第 35 组接收输入
    cause normalize_35: 第 35 组归一内容
  cause output_35: 第 35 组交付结果
cause wide_36: 第 36 组处理
  cause input_36: 第 36 组接收输入
    cause normalize_36: 第 36 组归一内容
  cause output_36: 第 36 组交付结果
cause wide_37: 第 37 组处理
  cause input_37: 第 37 组接收输入
    cause normalize_37: 第 37 组归一内容
  cause output_37: 第 37 组交付结果
cause wide_38: 第 38 组处理
  cause input_38: 第 38 组接收输入
    cause normalize_38: 第 38 组归一内容
  cause output_38: 第 38 组交付结果
cause wide_39: 第 39 组处理
  cause input_39: 第 39 组接收输入
    cause normalize_39: 第 39 组归一内容
  cause output_39: 第 39 组交付结果
cause wide_40: 第 40 组处理
  cause input_40: 第 40 组接收输入
    cause normalize_40: 第 40 组归一内容
  cause output_40: 第 40 组交付结果
cause wide_41: 第 41 组处理
  cause input_41: 第 41 组接收输入
    cause normalize_41: 第 41 组归一内容
  cause output_41: 第 41 组交付结果
cause wide_42: 第 42 组处理
  cause input_42: 第 42 组接收输入
    cause normalize_42: 第 42 组归一内容
  cause output_42: 第 42 组交付结果
cause wide_43: 第 43 组处理
  cause input_43: 第 43 组接收输入
    cause normalize_43: 第 43 组归一内容
  cause output_43: 第 43 组交付结果
cause wide_44: 第 44 组处理
  cause input_44: 第 44 组接收输入
    cause normalize_44: 第 44 组归一内容
  cause output_44: 第 44 组交付结果
cause wide_45: 第 45 组处理
  cause input_45: 第 45 组接收输入
    cause normalize_45: 第 45 组归一内容
  cause output_45: 第 45 组交付结果
cause wide_46: 第 46 组处理
  cause input_46: 第 46 组接收输入
    cause normalize_46: 第 46 组归一内容
  cause output_46: 第 46 组交付结果
cause wide_47: 第 47 组处理
  cause input_47: 第 47 组接收输入
    cause normalize_47: 第 47 组归一内容
  cause output_47: 第 47 组交付结果
cause wide_48: 第 48 组处理
  cause input_48: 第 48 组接收输入
    cause normalize_48: 第 48 组归一内容
  cause output_48: 第 48 组交付结果
cause wide_49: 第 49 组处理
  cause input_49: 第 49 组接收输入
    cause normalize_49: 第 49 组归一内容
  cause output_49: 第 49 组交付结果
cause wide_50: 第 50 组处理
  cause input_50: 第 50 组接收输入
    cause normalize_50: 第 50 组归一内容
  cause output_50: 第 50 组交付结果
cause wide_51: 第 51 组处理
  cause input_51: 第 51 组接收输入
    cause normalize_51: 第 51 组归一内容
  cause output_51: 第 51 组交付结果
cause wide_52: 第 52 组处理
  cause input_52: 第 52 组接收输入
    cause normalize_52: 第 52 组归一内容
  cause output_52: 第 52 组交付结果
cause wide_53: 第 53 组处理
  cause input_53: 第 53 组接收输入
    cause normalize_53: 第 53 组归一内容
  cause output_53: 第 53 组交付结果
cause wide_54: 第 54 组处理
  cause input_54: 第 54 组接收输入
    cause normalize_54: 第 54 组归一内容
  cause output_54: 第 54 组交付结果
cause wide_55: 第 55 组处理
  cause input_55: 第 55 组接收输入
    cause normalize_55: 第 55 组归一内容
  cause output_55: 第 55 组交付结果
cause wide_56: 第 56 组处理
  cause input_56: 第 56 组接收输入
    cause normalize_56: 第 56 组归一内容
  cause output_56: 第 56 组交付结果
cause wide_57: 第 57 组处理
  cause input_57: 第 57 组接收输入
    cause normalize_57: 第 57 组归一内容
  cause output_57: 第 57 组交付结果
cause wide_58: 第 58 组处理
  cause input_58: 第 58 组接收输入
    cause normalize_58: 第 58 组归一内容
  cause output_58: 第 58 组交付结果
cause wide_59: 第 59 组处理
  cause input_59: 第 59 组接收输入
    cause normalize_59: 第 59 组归一内容
  cause output_59: 第 59 组交付结果
cause wide_60: 第 60 组处理
  cause input_60: 第 60 组接收输入
    cause normalize_60: 第 60 组归一内容
  cause output_60: 第 60 组交付结果
cause wide_61: 第 61 组处理
  cause input_61: 第 61 组接收输入
    cause normalize_61: 第 61 组归一内容
  cause output_61: 第 61 组交付结果
cause wide_62: 第 62 组处理
  cause input_62: 第 62 组接收输入
    cause normalize_62: 第 62 组归一内容
  cause output_62: 第 62 组交付结果
cause wide_63: 第 63 组处理
  cause input_63: 第 63 组接收输入
    cause normalize_63: 第 63 组归一内容
  cause output_63: 第 63 组交付结果
cause wide_64: 第 64 组处理
  cause input_64: 第 64 组接收输入
    cause normalize_64: 第 64 组归一内容
  cause output_64: 第 64 组交付结果
cause wide_65: 第 65 组处理
  cause input_65: 第 65 组接收输入
    cause normalize_65: 第 65 组归一内容
  cause output_65: 第 65 组交付结果
cause wide_66: 第 66 组处理
  cause input_66: 第 66 组接收输入
    cause normalize_66: 第 66 组归一内容
  cause output_66: 第 66 组交付结果
cause wide_67: 第 67 组处理
  cause input_67: 第 67 组接收输入
    cause normalize_67: 第 67 组归一内容
  cause output_67: 第 67 组交付结果
cause wide_68: 第 68 组处理
  cause input_68: 第 68 组接收输入
    cause normalize_68: 第 68 组归一内容
  cause output_68: 第 68 组交付结果
cause wide_69: 第 69 组处理
  cause input_69: 第 69 组接收输入
    cause normalize_69: 第 69 组归一内容
  cause output_69: 第 69 组交付结果
cause wide_70: 第 70 组处理
  cause input_70: 第 70 组接收输入
    cause normalize_70: 第 70 组归一内容
  cause output_70: 第 70 组交付结果
cause wide_71: 第 71 组处理
  cause input_71: 第 71 组接收输入
    cause normalize_71: 第 71 组归一内容
  cause output_71: 第 71 组交付结果
cause wide_72: 第 72 组处理
  cause input_72: 第 72 组接收输入
    cause normalize_72: 第 72 组归一内容
  cause output_72: 第 72 组交付结果
cause wide_73: 第 73 组处理
  cause input_73: 第 73 组接收输入
    cause normalize_73: 第 73 组归一内容
  cause output_73: 第 73 组交付结果
cause wide_74: 第 74 组处理
  cause input_74: 第 74 组接收输入
    cause normalize_74: 第 74 组归一内容
  cause output_74: 第 74 组交付结果
cause wide_75: 第 75 组处理
  cause input_75: 第 75 组接收输入
    cause normalize_75: 第 75 组归一内容
  cause output_75: 第 75 组交付结果
cause wide_76: 第 76 组处理
  cause input_76: 第 76 组接收输入
    cause normalize_76: 第 76 组归一内容
  cause output_76: 第 76 组交付结果
cause wide_77: 第 77 组处理
  cause input_77: 第 77 组接收输入
    cause normalize_77: 第 77 组归一内容
  cause output_77: 第 77 组交付结果
cause wide_78: 第 78 组处理
  cause input_78: 第 78 组接收输入
    cause normalize_78: 第 78 组归一内容
  cause output_78: 第 78 组交付结果
cause wide_79: 第 79 组处理
  cause input_79: 第 79 组接收输入
    cause normalize_79: 第 79 组归一内容
  cause output_79: 第 79 组交付结果
cause wide_80: 第 80 组处理
  cause input_80: 第 80 组接收输入
    cause normalize_80: 第 80 组归一内容
  cause output_80: 第 80 组交付结果
cause wide_81: 第 81 组处理
  cause input_81: 第 81 组接收输入
    cause normalize_81: 第 81 组归一内容
  cause output_81: 第 81 组交付结果
cause wide_82: 第 82 组处理
  cause input_82: 第 82 组接收输入
    cause normalize_82: 第 82 组归一内容
  cause output_82: 第 82 组交付结果
cause wide_83: 第 83 组处理
  cause input_83: 第 83 组接收输入
    cause normalize_83: 第 83 组归一内容
  cause output_83: 第 83 组交付结果
cause wide_84: 第 84 组处理
  cause input_84: 第 84 组接收输入
    cause normalize_84: 第 84 组归一内容
  cause output_84: 第 84 组交付结果
cause wide_85: 第 85 组处理
  cause input_85: 第 85 组接收输入
    cause normalize_85: 第 85 组归一内容
  cause output_85: 第 85 组交付结果
cause wide_86: 第 86 组处理
  cause input_86: 第 86 组接收输入
    cause normalize_86: 第 86 组归一内容
  cause output_86: 第 86 组交付结果
cause wide_87: 第 87 组处理
  cause input_87: 第 87 组接收输入
    cause normalize_87: 第 87 组归一内容
  cause output_87: 第 87 组交付结果
cause wide_88: 第 88 组处理
  cause input_88: 第 88 组接收输入
    cause normalize_88: 第 88 组归一内容
  cause output_88: 第 88 组交付结果
cause wide_89: 第 89 组处理
  cause input_89: 第 89 组接收输入
    cause normalize_89: 第 89 组归一内容
  cause output_89: 第 89 组交付结果
cause wide_90: 第 90 组处理
  cause input_90: 第 90 组接收输入
    cause normalize_90: 第 90 组归一内容
  cause output_90: 第 90 组交付结果
cause wide_91: 第 91 组处理
  cause input_91: 第 91 组接收输入
    cause normalize_91: 第 91 组归一内容
  cause output_91: 第 91 组交付结果
cause wide_92: 第 92 组处理
  cause input_92: 第 92 组接收输入
    cause normalize_92: 第 92 组归一内容
  cause output_92: 第 92 组交付结果
cause wide_93: 第 93 组处理
  cause input_93: 第 93 组接收输入
    cause normalize_93: 第 93 组归一内容
  cause output_93: 第 93 组交付结果
cause wide_94: 第 94 组处理
  cause input_94: 第 94 组接收输入
    cause normalize_94: 第 94 组归一内容
  cause output_94: 第 94 组交付结果
cause wide_95: 第 95 组处理
  cause input_95: 第 95 组接收输入
    cause normalize_95: 第 95 组归一内容
  cause output_95: 第 95 组交付结果
cause wide_96: 第 96 组处理
  cause input_96: 第 96 组接收输入
    cause normalize_96: 第 96 组归一内容
  cause output_96: 第 96 组交付结果
cause wide_97: 第 97 组处理
  cause input_97: 第 97 组接收输入
    cause normalize_97: 第 97 组归一内容
  cause output_97: 第 97 组交付结果
cause wide_98: 第 98 组处理
  cause input_98: 第 98 组接收输入
    cause normalize_98: 第 98 组归一内容
  cause output_98: 第 98 组交付结果
cause wide_99: 第 99 组处理
  cause input_99: 第 99 组接收输入
    cause normalize_99: 第 99 组归一内容
  cause output_99: 第 99 组交付结果
cause wide_100: 第 100 组处理
  cause input_100: 第 100 组接收输入
    cause normalize_100: 第 100 组归一内容
  cause output_100: 第 100 组交付结果
cause wide_101: 第 101 组处理
  cause input_101: 第 101 组接收输入
    cause normalize_101: 第 101 组归一内容
  cause output_101: 第 101 组交付结果
cause wide_102: 第 102 组处理
  cause input_102: 第 102 组接收输入
    cause normalize_102: 第 102 组归一内容
  cause output_102: 第 102 组交付结果
cause wide_103: 第 103 组处理
  cause input_103: 第 103 组接收输入
    cause normalize_103: 第 103 组归一内容
  cause output_103: 第 103 组交付结果
cause wide_104: 第 104 组处理
  cause input_104: 第 104 组接收输入
    cause normalize_104: 第 104 组归一内容
  cause output_104: 第 104 组交付结果
cause wide_105: 第 105 组处理
  cause input_105: 第 105 组接收输入
    cause normalize_105: 第 105 组归一内容
  cause output_105: 第 105 组交付结果
cause wide_106: 第 106 组处理
  cause input_106: 第 106 组接收输入
    cause normalize_106: 第 106 组归一内容
  cause output_106: 第 106 组交付结果
cause wide_107: 第 107 组处理
  cause input_107: 第 107 组接收输入
    cause normalize_107: 第 107 组归一内容
  cause output_107: 第 107 组交付结果
cause wide_108: 第 108 组处理
  cause input_108: 第 108 组接收输入
    cause normalize_108: 第 108 组归一内容
  cause output_108: 第 108 组交付结果
cause wide_109: 第 109 组处理
  cause input_109: 第 109 组接收输入
    cause normalize_109: 第 109 组归一内容
  cause output_109: 第 109 组交付结果
cause wide_110: 第 110 组处理
  cause input_110: 第 110 组接收输入
    cause normalize_110: 第 110 组归一内容
  cause output_110: 第 110 组交付结果
cause wide_111: 第 111 组处理
  cause input_111: 第 111 组接收输入
    cause normalize_111: 第 111 组归一内容
  cause output_111: 第 111 组交付结果
cause wide_112: 第 112 组处理
  cause input_112: 第 112 组接收输入
    cause normalize_112: 第 112 组归一内容
  cause output_112: 第 112 组交付结果
cause wide_113: 第 113 组处理
  cause input_113: 第 113 组接收输入
    cause normalize_113: 第 113 组归一内容
  cause output_113: 第 113 组交付结果
cause wide_114: 第 114 组处理
  cause input_114: 第 114 组接收输入
    cause normalize_114: 第 114 组归一内容
  cause output_114: 第 114 组交付结果
cause wide_115: 第 115 组处理
  cause input_115: 第 115 组接收输入
    cause normalize_115: 第 115 组归一内容
  cause output_115: 第 115 组交付结果
cause wide_116: 第 116 组处理
  cause input_116: 第 116 组接收输入
    cause normalize_116: 第 116 组归一内容
  cause output_116: 第 116 组交付结果
cause wide_117: 第 117 组处理
  cause input_117: 第 117 组接收输入
    cause normalize_117: 第 117 组归一内容
  cause output_117: 第 117 组交付结果
cause wide_118: 第 118 组处理
  cause input_118: 第 118 组接收输入
    cause normalize_118: 第 118 组归一内容
  cause output_118: 第 118 组交付结果
cause wide_119: 第 119 组处理
  cause input_119: 第 119 组接收输入
    cause normalize_119: 第 119 组归一内容
  cause output_119: 第 119 组交付结果
cause wide_120: 第 120 组处理
  cause input_120: 第 120 组接收输入
    cause normalize_120: 第 120 组归一内容
  cause output_120: 第 120 组交付结果
cause wide_121: 第 121 组处理
  cause input_121: 第 121 组接收输入
    cause normalize_121: 第 121 组归一内容
  cause output_121: 第 121 组交付结果
cause wide_122: 第 122 组处理
  cause input_122: 第 122 组接收输入
    cause normalize_122: 第 122 组归一内容
  cause output_122: 第 122 组交付结果
cause wide_123: 第 123 组处理
  cause input_123: 第 123 组接收输入
    cause normalize_123: 第 123 组归一内容
  cause output_123: 第 123 组交付结果
cause wide_124: 第 124 组处理
  cause input_124: 第 124 组接收输入
    cause normalize_124: 第 124 组归一内容
  cause output_124: 第 124 组交付结果
cause wide_125: 第 125 组处理
  cause input_125: 第 125 组接收输入
    cause normalize_125: 第 125 组归一内容
  cause output_125: 第 125 组交付结果
cause wide_126: 第 126 组处理
  cause input_126: 第 126 组接收输入
    cause normalize_126: 第 126 组归一内容
  cause output_126: 第 126 组交付结果
cause wide_127: 第 127 组处理
  cause input_127: 第 127 组接收输入
    cause normalize_127: 第 127 组归一内容
  cause output_127: 第 127 组交付结果
cause wide_128: 第 128 组处理
  cause input_128: 第 128 组接收输入
    cause normalize_128: 第 128 组归一内容
  cause output_128: 第 128 组交付结果
    @note: 末组同样保留原生详情，不因离开首屏而省略。
~~~

~~~fishbone 连续深入的原因层级
effect: 追溯到具体原因
cause depth_1: 第 1 层原因
  cause depth_2: 第 2 层原因
    cause depth_3: 第 3 层原因
      cause depth_4: 第 4 层原因
        cause depth_5: 第 5 层原因
          cause depth_6: 第 6 层原因
            cause depth_7: 第 7 层原因
              cause depth_8: 第 8 层原因
                cause depth_9: 第 9 层原因
                  cause depth_10: 第 10 层原因
                    cause depth_11: 第 11 层原因
                      cause depth_12: 第 12 层原因
                        cause depth_13: 第 13 层原因
                          cause depth_14: 第 14 层原因
                            cause depth_15: 第 15 层原因
                              cause depth_16: 第 16 层原因
                                cause depth_17: 第 17 层原因
                                  cause depth_18: 第 18 层原因
                                    cause depth_19: 第 19 层原因
                                      cause depth_20: 第 20 层原因
                                        cause depth_21: 第 21 层原因
                                          cause depth_22: 第 22 层原因
                                            cause depth_23: 第 23 层原因
                                              cause depth_24: 第 24 层原因
                                                cause depth_25: 第 25 层原因
                                                  cause depth_26: 第 26 层原因
                                                    cause depth_27: 第 27 层原因
                                                      cause depth_28: 第 28 层原因
                                                        cause depth_29: 第 29 层原因
                                                          cause depth_30: 第 30 层原因
                                                            cause depth_31: 第 31 层原因
                                                              cause depth_32: 第 32 层原因
                                                                cause depth_33: 第 33 层原因
                                                                  cause depth_34: 第 34 层原因
                                                                    cause depth_35: 第 35 层原因
                                                                      cause depth_36: 第 36 层原因
                                                                        cause depth_37: 第 37 层原因
                                                                          cause depth_38: 第 38 层原因
                                                                            cause depth_39: 第 39 层原因
                                                                              cause depth_40: 第 40 层原因
                                                                                cause depth_41: 第 41 层原因
                                                                                  cause depth_42: 第 42 层原因
                                                                                    cause depth_43: 第 43 层原因
                                                                                      cause depth_44: 第 44 层原因
                                                                                        cause depth_45: 第 45 层原因
                                                                                          cause depth_46: 第 46 层原因
                                                                                            cause depth_47: 第 47 层原因
                                                                                              cause depth_48: 第 48 层原因
                                                                                                cause depth_49: 第 49 层原因
                                                                                                  cause depth_50: 第 50 层原因
                                                                                                    cause depth_51: 第 51 层原因
                                                                                                      cause depth_52: 第 52 层原因
                                                                                                        cause depth_53: 第 53 层原因
                                                                                                          cause depth_54: 第 54 层原因
                                                                                                            cause depth_55: 第 55 层原因
                                                                                                              cause depth_56: 第 56 层原因
                                                                                                                cause depth_57: 第 57 层原因
                                                                                                                  cause depth_58: 第 58 层原因
                                                                                                                    cause depth_59: 第 59 层原因
                                                                                                                      cause depth_60: 第 60 层原因
                                                                                                                        cause depth_61: 第 61 层原因
                                                                                                                          cause depth_62: 第 62 层原因
                                                                                                                            cause depth_63: 第 63 层原因
                                                                                                                              cause depth_64: 第 64 层原因
                                                                                                                                @note: 这是材料的最深层，层级线和详情应仍可检查。
~~~
