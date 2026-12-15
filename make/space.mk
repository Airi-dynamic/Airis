space: $$(call action_deps,space,status) ## maintenance 磁盘、归档与清理；ACTION=status|find|restore|archive|history|sentinel|experiment|disk|cache|output|clean
	$(call action_recipe,space,status)

SPACE = $(RUN_STEP) node srcs/tools/space.mjs

space.status.deps = host-env
define space.status
	@$(SPACE) status \
		$(if $(filter 1,$(DETAIL)),--detail,) \
		$(if $(filter 1,$(JSON)),--json,) \
		$(if $(filter 1,$(APPLY)),--apply,) \
		$(if $(filter 1,$(FRESH)),--fresh,) \
		$(if $(IDS),--ids=$(call shell_quote,$(IDS)),)
endef

space.find.deps = host-env
space.find = @$(SPACE) find $(call shell_quote,$(Q))
space.restore.deps = host-env
space.restore = @$(SPACE) restore $(call shell_quote,$(NAME)) $(if $(TO),--to=$(call shell_quote,$(TO)),)
space.archive.deps = host-env
space.archive = @$(SPACE) archive $(ARGS)
space.history.deps = host-env
space.history = @$(SPACE) history $(if $(DAYS),--days=$(call shell_quote,$(DAYS)),)
space.experiment.deps = host-env
space.experiment = @$(SPACE) exp $(call shell_quote,$(NAME)) $(if $(TTL),--ttl=$(call shell_quote,$(TTL)),)

space.sentinel.deps = host-env
space.sentinel = @$(RUN_STEP) node srcs/tools/space-sentinel.mjs $(or $(ARGS),status)
space.disk.deps = host-env
space.disk = @$(RUN_STEP) node srcs/tools/workspace-cache-maintenance.mjs $(if $(filter 1,$(APPLY)),--apply,) $(if $(filter 1,$(JSON)),--json,)
space.cache.deps = host-env
define space.cache
	@$(RUN_STEP) node srcs/compiler/cache-gc-cli.mjs \
		$(if $(filter 1,$(COMPILER_ONLY)),--compiler-only,) \
		$(if $(PROOFS),--proofs=$(call shell_quote,$(PROOFS)),) \
		$(if $(filter 1,$(SYMBOLS)),--symbols,) \
		$(if $(filter 1,$(JSON)),--json,) \
		$(if $(call enabled,$(DRY_RUN)),--dry-run,) \
		$(if $(CACHE_BUDGET_BYTES),--budget-bytes $(call shell_quote,$(CACHE_BUDGET_BYTES)),)
endef
space.output.deps = host-env
space.output = @$(RUN_STEP) node srcs/compiler/output-gc-cli.mjs $(OUTPUT_GC_ARGS)
space.clean.deps = clean-guard
space.clean = @$(RUN_STEP) python3 srcs/ops/clean_outputs.py --all --purge-cache $(call shell_quote,$(PURGE_CACHE))
