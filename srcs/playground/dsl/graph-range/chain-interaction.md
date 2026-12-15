# 【图形范围检查】长链的原生分行

第一条路径保留完整 256 个步骤、共享端点区间、明确换行和一个长标签步骤。沿正文检查首尾、转弯连接、区间标签与详情；第二块用于查看跨路径关系。

~~~flow 从输入逐步准备到最后呈现
path reading: 连续准备路径
  step unit_1: 第 1 项处理
  link ->
  step unit_2: 第 2 项处理
  link ->
  step unit_3: 第 3 项处理
  link ->
  step unit_4: 第 4 项处理
  link ->
  step unit_5: 第 5 项处理
  link ->
  step unit_6: 第 6 项处理
  link ->
  step unit_7: 第 7 项处理
  link ->
  step unit_8: 第 8 项处理
  link ->
  step unit_9: 第 9 项处理
  link ->
  step unit_10: 第 10 项处理
  link ->
  step unit_11: 第 11 项处理
  link ->
  step unit_12: 第 12 项处理
  link ->
  step unit_13: 第 13 项处理
  link ->
  step unit_14: 第 14 项处理
  link ->
  step unit_15: 第 15 项处理
  link ->: 继续下一组
  step unit_16: 第 16 项处理
  link ->
  step unit_17: 第 17 项处理
  link ->
  step unit_18: 第 18 项处理
  link ->
  step unit_19: 第 19 项处理
  link ->
  step unit_20: 第 20 项处理
  link ->
  step unit_21: 第 21 项处理
  link ->
  step unit_22: 第 22 项处理
  link -->
  step unit_23: 第 23 项处理
  link ->
  step unit_24: 第 24 项处理
  link ->
  step unit_25: 第 25 项处理
  link ->
  step unit_26: 第 26 项处理
  link ->
  step unit_27: 第 27 项处理
  link ->
  step unit_28: 第 28 项处理
  link ->
  step unit_29: 第 29 项处理
  link ->
  step unit_30: 第 30 项处理
  link =>
  step unit_31: 第 31 项处理
  link ->: 继续下一组
  step unit_32: 第 32 项处理
  link ->
  step unit_33: 第 33 项处理
  link ->
  step unit_34: 第 34 项处理
  link ->
  step unit_35: 第 35 项处理
  link ->
  step unit_36: 第 36 项处理
  link ->
  step unit_37: 第 37 项处理
  link ->
  step unit_38: 第 38 项处理
  link ->
  step unit_39: 第 39 项处理
  link ->
  step unit_40: 第 40 项处理
  link ->
  step unit_41: 第 41 项处理
  link ->
  step unit_42: 第 42 项处理
  link ->
  step unit_43: 第 43 项处理
  link ->
  step unit_44: 第 44 项处理
  link ->
  step unit_45: 第 45 项处理
  link -->
  step unit_46: 第 46 项处理
  link ->
  step unit_47: 第 47 项处理
  link ->: 继续下一组
  step unit_48: 第 48 项处理
  link ->
  step unit_49: 第 49 项处理
  link ->
  step unit_50: 第 50 项处理
  link ->
  step unit_51: 第 51 项处理
  link ->
  step unit_52: 第 52 项处理
  link ->
  step unit_53: 第 53 项处理
  link ->
  step unit_54: 第 54 项处理
  link ->
  step unit_55: 第 55 项处理
  link ->
  step unit_56: 第 56 项处理
  link ->
  step unit_57: 第 57 项处理
  link ->
  step unit_58: 第 58 项处理
  link ->
  step unit_59: 第 59 项处理
  link ->
  step unit_60: 第 60 项处理
  link ->
  step unit_61: 第 61 项处理
  link =>
  step unit_62: 第 62 项处理
  link ->
  step unit_63: 第 63 项处理
  link ->: 继续下一组
  step unit_64: 第 64 项处理
  link ->
  step unit_65: 第 65 项处理
  link ->
  step unit_66: 第 66 项处理
  link ->
  step unit_67: 第 67 项处理
  link ->
  step unit_68: 第 68 项处理
  link -->
  step unit_69: 第 69 项处理
  link ->
  step unit_70: 第 70 项处理
  link ->
  step unit_71: 第 71 项处理
  link ->
  step unit_72: 第 72 项处理
  link ->
  step unit_73: 第 73 项处理
  link ->
  step unit_74: 第 74 项处理
  link ->
  step unit_75: 第 75 项处理
  link ->
  step unit_76: 第 76 项处理
  link ->
  step unit_77: 第 77 项处理
  link ->
  step unit_78: 第 78 项处理
  link ->
  step unit_79: 第 79 项处理
  link ->: 继续下一组
  step unit_80: 第 80 项处理
  link ->
  step unit_81: 第 81 项处理
  link ->
  step unit_82: 第 82 项处理
  link ->
  step unit_83: 第 83 项处理
  link ->
  step unit_84: 第 84 项处理
  link ->
  step unit_85: 第 85 项处理
  link ->
  step unit_86: 第 86 项处理
  link ->
  step unit_87: 第 87 项处理
  link ->
  step unit_88: 第 88 项处理
  link ->
  step unit_89: 第 89 项处理
  link ->
  step unit_90: 第 90 项处理
  link ->
  step unit_91: 第 91 项处理
  link -->
  step unit_92: 第 92 项处理
  link =>
  step unit_93: 第 93 项处理
  link ->
  step unit_94: 第 94 项处理
  link ->
  step unit_95: 第 95 项处理
  link ->: 继续下一组
  step unit_96: 第 96 项处理
  link ->
  step unit_97: 第 97 项处理
  link ->
  step unit_98: 第 98 项处理
  link ->
  step unit_99: 第 99 项处理
  link ->
  step unit_100: 第 100 项处理
  link ->
  step unit_101: 第 101 项处理
  link ->
  step unit_102: 第 102 项处理
  link ->
  step unit_103: 第 103 项处理
  link ->
  step unit_104: 第 104 项处理
  link ->
  step unit_105: 第 105 项处理
  link ->
  step unit_106: 第 106 项处理
  link ->
  step unit_107: 第 107 项处理
  link ->
  step unit_108: 第 108 项处理
  link ->
  step unit_109: 第 109 项处理
  link ->
  step unit_110: 第 110 项处理
  link ->
  step unit_111: 第 111 项处理
  link ->: 继续下一组
  step unit_112: 第 112 项处理
  link ->
  step unit_113: 第 113 项处理
  link ->
  step unit_114: 第 114 项处理
  link -->
  step unit_115: 第 115 项处理
  link ->
  step unit_116: 第 116 项处理
  link ->
  step unit_117: 第 117 项处理
  link ->
  step unit_118: 第 118 项处理
  link ->
  step unit_119: 第 119 项处理
  link ->
  step unit_120: 第 120 项处理
  link ->
  step unit_121: 第 121 项处理
  link ->
  step unit_122: 第 122 项处理
  link ->
  step unit_123: 第 123 项处理
  link =>
  step unit_124: 第 124 项处理
  link ->
  step unit_125: 第 125 项处理
  link ->
  step unit_126: 第 126 项处理
  link ->
  step unit_127: 第 127 项处理
  link ->: 继续下一组
  step unit_128: 读取 field_1::field_2::field_3::field_4::field_5::field_6::field_7::field_8::field_9::field_10::field_11::field_12::field_13::field_14::field_15::field_16::field_17::field_18::field_19::field_20::field_21::field_22::field_23::field_24::field_25::field_26::field_27::field_28::field_29::field_30::field_31::field_32::field_33::field_34::field_35::field_36::field_37::field_38::field_39::field_40::field_41::field_42::field_43::field_44::field_45::field_46::field_47::field_48
  link ->
  step unit_129: 第 129 项处理
  link ->
  step unit_130: 第 130 项处理
  link ->
  step unit_131: 第 131 项处理
  link ->
  step unit_132: 第 132 项处理
  link ->
  step unit_133: 第 133 项处理
  link ->
  step unit_134: 第 134 项处理
  link ->
  step unit_135: 第 135 项处理
  link ->
  step unit_136: 第 136 项处理
  link ->
  step unit_137: 第 137 项处理
  link -->
  step unit_138: 第 138 项处理
  link ->
  step unit_139: 第 139 项处理
  link ->
  step unit_140: 第 140 项处理
  link ->
  step unit_141: 第 141 项处理
  link ->
  step unit_142: 第 142 项处理
  link ->
  step unit_143: 第 143 项处理
  link ->: 继续下一组
  step unit_144: 第 144 项处理
  link ->
  step unit_145: 第 145 项处理
  link ->
  step unit_146: 第 146 项处理
  link ->
  step unit_147: 第 147 项处理
  link ->
  step unit_148: 第 148 项处理
  link ->
  step unit_149: 第 149 项处理
  link ->
  step unit_150: 第 150 项处理
  link ->
  step unit_151: 第 151 项处理
  link ->
  step unit_152: 第 152 项处理
  link ->
  step unit_153: 第 153 项处理
  link ->
  step unit_154: 第 154 项处理
  link =>
  step unit_155: 第 155 项处理
  link ->
  step unit_156: 第 156 项处理
  link ->
  step unit_157: 第 157 项处理
  link ->
  step unit_158: 第 158 项处理
  link ->
  step unit_159: 第 159 项处理
  link ->: 继续下一组
  step unit_160: 第 160 项处理
  link -->
  step unit_161: 第 161 项处理
  link ->
  step unit_162: 第 162 项处理
  link ->
  step unit_163: 第 163 项处理
  link ->
  step unit_164: 第 164 项处理
  link ->
  step unit_165: 第 165 项处理
  link ->
  step unit_166: 第 166 项处理
  link ->
  step unit_167: 第 167 项处理
  link ->
  step unit_168: 第 168 项处理
  link ->
  step unit_169: 第 169 项处理
  link ->
  step unit_170: 第 170 项处理
  link ->
  step unit_171: 第 171 项处理
  link ->
  step unit_172: 第 172 项处理
  link ->
  step unit_173: 第 173 项处理
  link ->
  step unit_174: 第 174 项处理
  link ->
  step unit_175: 第 175 项处理
  link ->: 继续下一组
  step unit_176: 第 176 项处理
  link ->
  step unit_177: 第 177 项处理
  link ->
  step unit_178: 第 178 项处理
  link ->
  step unit_179: 第 179 项处理
  link ->
  step unit_180: 第 180 项处理
  link ->
  step unit_181: 第 181 项处理
  link ->
  step unit_182: 第 182 项处理
  link ->
  step unit_183: 第 183 项处理
  link -->
  step unit_184: 第 184 项处理
  link ->
  step unit_185: 第 185 项处理
  link =>
  step unit_186: 第 186 项处理
  link ->
  step unit_187: 第 187 项处理
  link ->
  step unit_188: 第 188 项处理
  link ->
  step unit_189: 第 189 项处理
  link ->
  step unit_190: 第 190 项处理
  link ->
  step unit_191: 第 191 项处理
  link ->: 继续下一组
  step unit_192: 第 192 项处理
  link ->
  step unit_193: 第 193 项处理
  link ->
  step unit_194: 第 194 项处理
  link ->
  step unit_195: 第 195 项处理
  link ->
  step unit_196: 第 196 项处理
  link ->
  step unit_197: 第 197 项处理
  link ->
  step unit_198: 第 198 项处理
  link ->
  step unit_199: 第 199 项处理
  link ->
  step unit_200: 第 200 项处理
  link ->
  step unit_201: 第 201 项处理
  link ->
  step unit_202: 第 202 项处理
  link ->
  step unit_203: 第 203 项处理
  link ->
  step unit_204: 第 204 项处理
  link ->
  step unit_205: 第 205 项处理
  link ->
  step unit_206: 第 206 项处理
  link -->
  step unit_207: 第 207 项处理
  link ->: 继续下一组
  step unit_208: 第 208 项处理
  link ->
  step unit_209: 第 209 项处理
  link ->
  step unit_210: 第 210 项处理
  link ->
  step unit_211: 第 211 项处理
  link ->
  step unit_212: 第 212 项处理
  link ->
  step unit_213: 第 213 项处理
  link ->
  step unit_214: 第 214 项处理
  link ->
  step unit_215: 第 215 项处理
  link ->
  step unit_216: 第 216 项处理
  link =>
  step unit_217: 第 217 项处理
  link ->
  step unit_218: 第 218 项处理
  link ->
  step unit_219: 第 219 项处理
  link ->
  step unit_220: 第 220 项处理
  link ->
  step unit_221: 第 221 项处理
  link ->
  step unit_222: 第 222 项处理
  link ->
  step unit_223: 第 223 项处理
  link ->: 继续下一组
  step unit_224: 第 224 项处理
  link ->
  step unit_225: 第 225 项处理
  link ->
  step unit_226: 第 226 项处理
  link ->
  step unit_227: 第 227 项处理
  link ->
  step unit_228: 第 228 项处理
  link ->
  step unit_229: 第 229 项处理
  link -->
  step unit_230: 第 230 项处理
  link ->
  step unit_231: 第 231 项处理
  link ->
  step unit_232: 第 232 项处理
  link ->
  step unit_233: 第 233 项处理
  link ->
  step unit_234: 第 234 项处理
  link ->
  step unit_235: 第 235 项处理
  link ->
  step unit_236: 第 236 项处理
  link ->
  step unit_237: 第 237 项处理
  link ->
  step unit_238: 第 238 项处理
  link ->
  step unit_239: 第 239 项处理
  link ->: 继续下一组
  step unit_240: 第 240 项处理
  link ->
  step unit_241: 第 241 项处理
  link ->
  step unit_242: 第 242 项处理
  link ->
  step unit_243: 第 243 项处理
  link ->
  step unit_244: 第 244 项处理
  link ->
  step unit_245: 第 245 项处理
  link ->
  step unit_246: 第 246 项处理
  link ->
  step unit_247: 第 247 项处理
  link =>
  step unit_248: 第 248 项处理
  link ->
  step unit_249: 第 249 项处理
  link ->
  step unit_250: 第 250 项处理
  link ->
  step unit_251: 第 251 项处理
  link ->
  step unit_252: 第 252 项处理
  link -->
  step unit_253: 第 253 项处理
  link ->
  step unit_254: 第 254 项处理
  link ->
  step unit_255: 第 255 项处理
  link ->: 继续下一组
  step unit_256: 第 256 项处理
    @note: 路径的最后一个步骤应可聚焦，并能打开这段说明。
  span unit_1..unit_64: 输入与前期准备
  span unit_64..unit_128: 解析与布局
  span unit_96..unit_192: 跨阶段的等待
  span unit_192..unit_256: 最后呈现
  break after unit_64
  break after unit_192
~~~

~~~flow 两条路径之间的真实转交
path request: 请求主线
  step accept: 接收请求
  link ->: 已收到
  step prepare: 准备请求
  link =>: 已准备
  step present: 呈现结果
  span accept..prepare: 请求准备
  break after prepare
path background: 后台主线
  step fetch: 获取资源
  link ->: 资源就绪
  step decode: 解码资源
  link ->: 交付结果
  step release: 释放临时资源
connect prepare => fetch: 申请所需资源
connect decode -> present: 交付可用结果
~~~

长链末尾仍是第 256 项处理；跨路径图中两条额外关系保留各自端点。

