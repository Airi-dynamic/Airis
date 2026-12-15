build: $$(call action_deps,build,run) ## build 构建文档；ACTION=run|minimap|dev|configure|install|status|stop
	$(call action_recipe,build,run)

build.run.deps = build-guard
define build.run
	@$(PREPARE_DEPENDENCIES)
	$(call compile_documents,$(BUILD_OUTPUT_ROOT),$(BUILD_ARGV))
endef

define compile_documents
	@(cd srcs && AIRI_COMPILER_OUTPUT_ROOT=$(call shell_quote,$(1)) \
		$(RUN_STEP) node compiler/command-service-cli.mjs build $(2) $(if $(call enabled,$(FORCE)),--force,))
	@$(call preview_command,$(1),$(if $(call enabled,$(PREVIEW)),start,touch))
endef

build.minimap.deps = build-guard
define build.minimap
	@$(PREPARE_DEPENDENCIES)
	@$(BUILD_OUTPUT_ENV) $(RUN_STEP) node srcs/scripts/build-frozen-minimap.mjs \
		$(SCOPE_ARGV) $(if $(PROFILE),--profile $(call shell_quote,$(PROFILE)),) $(MINIMAP_ARGS)
endef

build.dev.deps = host-env
build.dev = @cd srcs && NETWORK_PROFILE=$(call shell_quote,$(NETWORK_PROFILE_PATH)) $(RUN_STEP) node compiler/cli.mjs dev \
	$(COLLECTION_ARGV) $(if $(PORT),--port $(call shell_quote,$(PORT)),) \
	$(if $(PROFILE),--profile $(call shell_quote,$(PROFILE)),)
build.configure.deps = host-env
build.configure = @$(RUN_STEP) node srcs/scripts/configure-build.mjs $(call shell_quote,$(or $(PROFILE),auto))
build.install = @$(PREPARE_DEPENDENCIES) --force
build.status.deps = scope-check host-env
build.status = @$(BUILD_OUTPUT_ENV) $(RUN_STEP) node srcs/compiler/command-service-cli.mjs status
build.stop.deps = scope-check host-env
build.stop = @$(BUILD_OUTPUT_ENV) $(RUN_STEP) node srcs/compiler/command-service-cli.mjs stop

VERSION_STATE = python3 srcs/ops/version.py

version: $$(call action_deps,version,show) host-env ## build 查看版本；ACTION=show|sync|major|stamp
	$(call action_recipe,version,show)

version.show = @$(VERSION_STATE) show
version.sync = @$(VERSION_STATE) sync $(if $(call enabled,$(DRY_RUN)),--dry-run,)
version.major = @$(RUN_STEP) $(VERSION_STATE) new-major $(if $(call enabled,$(DRY_RUN)),--dry-run,) $(if $(MESSAGE),--message $(call shell_quote,$(MESSAGE)),)
version.stamp = @python3 srcs/ops/build_stamp.py show

PREVIEW_OPTIONS = $(if $(DOCUMENT_SELECTION),--document=$(call shell_quote,$(DOCUMENT_SELECTION)),) \
	$(if $(PORT),--port=$(call shell_quote,$(PORT)),) \
	$(if $(TTL),--ttl=$(call shell_quote,$(TTL)),) \
	$(if $(HOST),--host=$(call shell_quote,$(HOST)),)

preview_command = NETWORK_PROFILE=$(call shell_quote,$(NETWORK_PROFILE_PATH)) \
	$(RUN_STEP) node srcs/tools/space.mjs preview $(call shell_quote,$(1)) \
	--action=$(call shell_quote,$(2)) $(PREVIEW_OPTIONS)

preview: ## build 本机预览；ACTION=start|stop|status
	@$(RUN_STEP_LOG) python3 srcs/ops/ensure_node.py --required $(call shell_quote,$(NODE_VERSION)) --managed
	@$(call preview_command,$(or $(DIR),$(BUILD_OUTPUT_ROOT)),$(call selected_action,start))
