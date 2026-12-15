help: ## maintenance 查看命令；TOPIC=dsl 查询 DSL
ifeq ($(TOPIC),dsl)
	@node srcs/tools/dsl-help.mjs $(call shell_quote,$(DSL))
else
	@LC_ALL=C awk -v mode=help -v topic=$(call shell_quote,$(or $(TOPIC),common)) -f srcs/ops/make_targets.awk $(MAKEFILE_LIST)
	$(if $(filter common,$(or $(TOPIC),common)),@printf '\nDocs 常用命令\n  make site ACTION=register SITE=/path/to/site RUNTIME=/path/to/local-runtime.json\n  make build SCOPE=guide PREVIEW=1\n  make publish SCOPE=guide PRE=1 DRY_RUN=1\n  make verify\n  make format CHECK=1\n  make help TOPIC=dsl DSL=image\n\n全部命令：make help TOPIC=all\n')
	$(if $(filter blog blog-withdraw blog-publish blog-republish,$(TOPIC)),@printf '\n撤回正式稿：make blog-withdraw POST=<短名>，再更新线上站点\n草稿预览：make blog ACTION=preview DRAFTS=1\n框架重发检查：make blog-republish DRY_RUN=1\n博客配置：config/blog.json\n')
	$(if $(filter all build publish,$(TOPIC)),@printf '\nSCOPE 接受集合、空格分隔的多个集合、单篇 .md 或 all。发布只接受集合或 all。\n')
endif
