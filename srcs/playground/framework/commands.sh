make author ACTION=playground KIND=dsl             # 全部 DSL，地图默认关闭。
make author ACTION=playground KIND=framework       # 框架行为与六语言源码，地图默认开启。
make author ACTION=playground KIND=dsl MAP=1       # 显式检查 DSL 的真实全篇地图。
make author ACTION=playground KIND=framework MAP=0 # 调查不含地图的阅读行为。
