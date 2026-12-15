author: $$(call action_deps,author,maintain) ## authoring 文档维护；ACTION=maintain|rename|playground
	$(call action_recipe,author,maintain)

author.maintain.deps = host-env
author.maintain = @$(RUN_STEP) node srcs/tools/maintain-authoring.mjs $(if $(call enabled,$(DRY_RUN)),--dry-run,)
author.rename.deps = host-env
define author.rename
	@$(RUN_STEP) node srcs/tools/maintain-authoring.mjs \
		$(if $(call enabled,$(DRY_RUN)),--dry-run,) \
		--rename $(call shell_quote,$(FROM)) $(call shell_quote,$(TO))
endef

KIND ?= framework
define author.playground
	@$(PREPARE_DEPENDENCIES)
	@NETWORK_PROFILE=$(call shell_quote,$(NETWORK_PROFILE_PATH)) $(RUN_STEP) node srcs/tools/playground.mjs \
		--kind $(call shell_quote,$(KIND)) \
		$(if $(SOURCESET),--source-set $(call shell_quote,$(SOURCESET)),) \
		$(if $(MAP),--map $(call shell_quote,$(MAP)),) \
		$(if $(SECTIONS),--sections $(call shell_quote,$(SECTIONS)),) \
		$(if $(DEPTH),--depth $(call shell_quote,$(DEPTH)),) \
		$(if $(PARAGRAPHS),--paragraphs $(call shell_quote,$(PARAGRAPHS)),) \
		$(if $(call enabled,$(GENERATE)),--generate-only,) \
		$(if $(call enabled,$(RAW)),--raw,) \
		$(if $(call enabled,$(WATCH)),--watch,) \
		$(if $(call enabled,$(SERVE)),--serve,) \
		$(if $(PORT),--port $(call shell_quote,$(PORT)),)
endef
