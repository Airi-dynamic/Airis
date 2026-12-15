verify: $$(call action_deps,verify,all) host-env ## quality 检查代码与配置；ACTION=all|config|test|comments|coverage|context
	$(call action_recipe,verify,all)

define verify.all
	$(verify.config)
	@cd srcs && $(RUN_STEP_LOG) npm run verify:code
endef
verify.config = @$(RUN_STEP) node srcs/scripts/config-loader.mjs validate >/dev/null
verify.test = @cd srcs && $(RUN_STEP_LOG) npm test
verify.comments = @$(RUN_STEP) node srcs/scripts/audit-code-comments.mjs $(COMMENT_ARGS)
EVAL_DIRS ?= $(COLLECTIONS)
define verify.coverage
	@$(RUN_STEP) node srcs/scripts/eval-coverage.mjs $(if $(filter 1 full,$(DETAIL)),--verbose,) \
		$(foreach dir,$(EVAL_DIRS),$(call shell_quote,$(dir))) $(EVAL_ARGS)
endef
define verify.context
	@$(RUN_STEP) node srcs/scripts/context-coverage.mjs \
		$(foreach dir,$(SELECTED_COLLECTIONS),$(call shell_quote,$(dir))) $(if $(filter 1 full,$(DETAIL)),--details,)
endef

format: $$(call action_deps,format,all) host-env ## quality 格式化；ACTION=all|docs，CHECK=1 只检查
	$(call action_recipe,format,all)

format.all = @cd srcs && $(RUN_STEP_LOG) npm run $(if $(call enabled,$(CHECK)),format:check,format)
format.docs = @cd srcs && $(RUN_STEP_LOG) npm run $(if $(call enabled,$(CHECK)),docs:format:check,docs:format)

inspect: $$(call action_deps,inspect,count) host-env ## quality 查看源码统计；ACTION=count|tree，COUNT_ARGS 选择范围
	$(call action_recipe,inspect,count)

inspect.count = @$(RUN_STEP) python3 srcs/ops/count_lines.py count $(COUNT_ARGS)
inspect.tree = @$(RUN_STEP) python3 srcs/ops/count_lines.py tree $(COUNT_ARGS)
