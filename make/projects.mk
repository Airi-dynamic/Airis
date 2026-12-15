projects: $$(call action_deps,projects,versions) host-env ## projects 项目版本与源码；ACTION=versions|sync|verify
	$(call action_recipe,projects,versions)

PROJECT_SELECTION = $(COLLECTION_ARGV) $(foreach project,$(PROJECTS),--project $(call shell_quote,$(project)))

define projects.versions
	@case $(call shell_quote,$(or $(DETAIL),compact)) in compact|summary|tree|stats|full) ;; *) echo 'DETAIL=compact|summary|tree|stats|full' >&2; exit 2;; esac
	@$(RUN_STEP) python3 srcs/ops/project_versions.py $(PROJECT_SELECTION) \
		$(if $(filter 1 yes on,$(OFFLINE)),--offline,) \
		$(if $(filter summary tree full,$(DETAIL)),--summary,) \
		$(if $(filter tree full,$(DETAIL)),--tree,) \
		$(if $(filter stats full,$(DETAIL)),--stats,) \
		$(if $(LIMIT),--limit $(call shell_quote,$(LIMIT)),) $(PROJECT_ARGS)
endef
projects.sync = @$(RUN_STEP) python3 srcs/ops/project_sources.py sync $(PROJECT_SELECTION) --migrate-legacy
projects.verify = @$(RUN_STEP) python3 srcs/ops/project_sources.py verify $(PROJECT_SELECTION)

resources: ## projects 集合与项目资源；ACTION=status|scope|sync|verify|prepare|gc，APPLY=1 执行维护
	@$(PREPARE_DEPENDENCIES)
	@$(RUN_STEP) node srcs/tools/resources.mjs $(call shell_quote,$(call selected_action,status)) $(PROJECT_SELECTION) \
		$(if $(call enabled,$(JSON)),--json,) \
		$(if $(call enabled,$(APPLY)),--apply,)

sources: host-env ## projects 会话来源管线：ACTION=status|scan|maintain|next|resolve|verify，SCOPE=docs
	@$(RUN_STEP) node srcs/compiler/source-metadata-cli.mjs $(call shell_quote,$(call selected_action,status)) \
		$(call shell_quote,$(or $(SCOPE),$(SRC_ROOT))) $(SOURCE_ARGS)

symbols: $$(call action_deps,symbols,check) host-env ## projects 静态索引；ACTION=check|index|plan|update
	$(call action_recipe,symbols,check)

symbols.check = @$(RUN_STEP) node srcs/compiler/symbols-cli.mjs $(COLLECTION_ARGV) $(SYMBOL_ARGS)
symbols.index = $(call collect_symbols,)
symbols.plan = $(call collect_symbols,--operation plan)
symbols.update = $(call collect_symbols,--operation update)

# 全量采集补齐缺少的源码。增量动作先检验现有锁定输入。
define collect_symbols
	@test -n $(call shell_quote,$(strip $(PROJECTS))) || { echo '请显式指定 PROJECTS。' >&2; exit 2; }
	@$(RUN_STEP) node srcs/compiler/semantic-index.mjs \
		$(foreach project,$(PROJECTS),--project $(call shell_quote,$(project))) $(1) $(SYMBOL_ARGS)
endef

examples: $$(call action_deps,examples,check) host-env ## projects 集合示例资产；ACTION=check|format|snapshot，COLLECTION 选择集合
	$(call action_recipe,examples,check)

examples.check = @$(RUN_STEP) node srcs/tools/format-examples.mjs --check $(COLLECTION_ARGV)
examples.format = @$(RUN_STEP) node srcs/tools/format-examples.mjs --write $(COLLECTION_ARGV)
define examples.snapshot
	$(examples.check)
	@$(RUN_STEP) node srcs/tools/refresh-example-snapshot.mjs --write $(COLLECTION_ARGV)
endef
