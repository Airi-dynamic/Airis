import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import astro from "eslint-plugin-astro";
import globals from "globals";
import tseslint from "typescript-eslint";

export default [
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      ".astro/**",
      ".cache/**",
      ".audit/**",
      "tests/fixtures/**",
      "playground/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...astro.configs.recommended,
  prettier,
  {
    // 构建脚本、测试与插件都在 Node 里跑，但 page.evaluate 的回调会被当作
    // 普通源码解析，所以浏览器全局量同样要认。
    files: ["**/*.{mjs,js,cjs}"],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: { "no-undef": "error" },
  },
  {
    files: ["**/*.{ts,tsx}", "**/*.astro"],
    rules: { "no-undef": "off" },
  },
  {
    files: ["compiler/**/*.mjs"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["../tools/*", "../tools/**"],
              message: "Production compiler modules must not depend on developer tools.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["platform/**/*.mjs"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["../compiler/*", "../compiler/**", "../tools/*", "../tools/**"],
              message: "Platform services must not depend on compiler orchestration or developer tools.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/client/**/*.{ts,tsx}", "src/components/**/*.tsx"],
    languageOptions: { globals: globals.browser },
  },
  {
    rules: {
      // 允许 == null 同时匹配 null 和 undefined。
      eqeqeq: ["error", "smart"],

      // 本仓正则工作在终端的 ANSI 序列、字符宽度判定与文件名非法字符上，
      // 命中 \x00-\x1f 是需求而不是笔误，这条规则的前提在这里不成立。
      "no-control-regex": "off",

      // 未使用的参数、变量、解构位用前导下划线标记是既有约定，按前缀识别而不是
      // 逐个往忽略名单里加名字。
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          args: "after-used",
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],

      // 空 catch 是本仓表达「这个异常可忽略」的既有写法（剪贴板降级、localStorage
      // 读取失败、探测性解析），不是漏写的错误处理。
      "no-empty": ["error", { allowEmptyCatch: true }],

      // 紧凑文件里用三元当语句做二选一分支（`cond ? a() : b()`）是既有写法，
      // 展开成 if/else 只是增加行数。
      "@typescript-eslint/no-unused-expressions": ["error", { allowTernary: true }],

      // Dynamic worker and third-party boundaries still need narrower types.
      "@typescript-eslint/no-explicit-any": "warn",
    },
  },
];
