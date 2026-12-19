HELP_TOPIC := $(if $(filter $(BLOG_ALIASES),$(TOPIC)),blog,$(or $(TOPIC),common))

help: ## maintenance 查看命令；TOPIC=dsl 查询 DSL
ifeq ($(TOPIC),dsl)
	@node srcs/tools/dsl-help.mjs $(call shell_quote,$(DSL))
else
	@LC_ALL=C awk -v mode=help -v topic=$(call shell_quote,$(HELP_TOPIC)) -f srcs/ops/make_targets.awk $(MAKEFILE_LIST)
	$(if $(filter common,$(HELP_TOPIC)),@printf '  make help TOPIC=blog 查看博客用法\n\nDocs 常用命令\n  make site ACTION=register SITE=/path/to/site RUNTIME=/path/to/local-runtime.json\n  make build SCOPE=guide PREVIEW=1\n  make publish SCOPE=guide PRE=1 DRY_RUN=1\n  make verify\n  make format CHECK=1\n  make help TOPIC=dsl DSL=image\n\n全部命令：make help TOPIC=all\n')
ifeq ($(HELP_TOPIC),blog)
	@printf '%s\n' '' \
		'  make blog ACTION=new                      新建草稿' \
		'  make blog ACTION=preview DRAFTS=1         本地预览，含草稿' \
		'  make blog ACTION=ready                    将草稿转为正式稿，保留原日期或指定 DATE' \
		'  make blog ACTION=publish                  发布正式稿，可用 DRY_RUN=1 先检查' \
		'  make blog ACTION=publish BLOG_TARGET=all  同步更新全部已配置的入口' \
		'  make blog ACTION=withdraw                 将正式稿撤回草稿' \
		'  make blog ACTION=archive POST=first-note  将 first-note 移至本地存档' \
		'' '转正、撤回可用 POST 指定文章。只有 publish 会更新线上站点。'
endif
	$(if $(filter all build publish,$(TOPIC)),@printf '\nSCOPE 接受集合、空格分隔的多个集合、单篇 .md 或 all。发布只接受集合或 all。\n')
endif
