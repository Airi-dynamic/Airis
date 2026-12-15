ARGS ?=
PUBLISH_PRE = $(if $(call enabled,$(PRE)),--pre,)
PUBLISH_WEBSITE = $(filter 1,$(WEBSITE))
PUBLISH_FORCE = $(if $(and $(SELECTED_ALL),$(call enabled,$(FORCE))),$(if $(PUBLISH_WEBSITE),,--force-upload))
PUBLISH_ARGV = $(if $(SEMANTIC_BATCH),,$(ALL_ARGV) $(COLLECTION_ARGV) $(PUBLISH_FORCE)) $(PUBLISH_PRE) $(ARGS)
PUBLISH_BOTH = $(if $(or $(PUBLISH_PRE),$(filter 0 false off no,$(PRE)),$(PUBLISH_WEBSITE),$(SEMANTIC_BATCH)),,$(SELECTED_ALL))
WEBSITE_CONFLICT_ARGS = $(strip $(PUBLISH_PRE) $(SEMANTIC_BATCH) $(DOCUMENT_OUTPUT) $(ARGS) $(SELECTED_COLLECTIONS))

publish-guard: scope-check
	@if [ -n $(call shell_quote,$(strip $(COLLECTION) $(COLLECTIONS) $(call enabled,$(ALL)))) ]; then \
		echo '错误：请用 SCOPE=集合或 SCOPE=all 指定发布范围。' >&2; exit 2; fi
	@if [ -z $(call shell_quote,$(strip $(SELECTED_COLLECTIONS) $(SELECTED_ALL))) ] && \
		{ [ -z $(call shell_quote,$(strip $(SEMANTIC_BATCH))) ] || \
		[ -z $(call shell_quote,$(strip $(DOCUMENT_OUTPUT))) ]; }; then \
		echo '错误：请设置 SCOPE=集合或 SCOPE=all。' >&2; exit 2; fi
	@if [ -n $(call shell_quote,$(filter -c --all --collection --collection=% --document --document=% --pre,$(ARGS))) ]; then \
		echo '错误：请通过 SCOPE 选择集合，通过 PRE 选择发布区。' >&2; exit 2; fi
	@if [ -n $(call shell_quote,$(strip $(SELECTED_DOCUMENT))) ]; then \
		echo '错误：单篇仅供隔离预览。发布请用 SCOPE 指定集合；文档批次使用 DOCUMENT_OUTPUT、SEMANTIC_BATCH 与 PRE=1。' >&2; exit 2; fi
	@if [ $(call shell_quote,$(WEBSITE)) = '1' ] && \
		[ -n $(call shell_quote,$(WEBSITE_CONFLICT_ARGS)) ]; then \
		echo '错误：WEBSITE=1 独立发布网站，不能与 PRE、文档批次或 bucket 参数组合。' >&2; exit 2; \
	fi
	@if [ -n $(call shell_quote,$(filter --delete-target,$(ARGS))) ]; then \
		echo '错误：删除远端目标请用 make publish ACTION=delete TARGET=...。' >&2; \
		exit 1; \
	fi
	@if [ -n $(call shell_quote,$(strip $(SEMANTIC_BATCH))) ] && [ -z $(call shell_quote,$(PUBLISH_PRE)) ]; then \
		echo '错误：语义批次仅允许发布 pre；请使用 PRE=1。' >&2; exit 2; \
	fi
	@if [ -n $(call shell_quote,$(strip $(DOCUMENT_OUTPUT))) ] && [ -z $(call shell_quote,$(strip $(SEMANTIC_BATCH))) ]; then \
		echo '错误：文档分批发布必须提供该冻结产物的 SEMANTIC_BATCH 验收回执。' >&2; exit 2; \
	fi

# 普通发布默认交付现场原生地图；MAP_DELIVERY=prebuilt 等待离线地图后传输。

publish: $$(call action_deps,publish,deploy) ## publish 更新 Docs；SCOPE=all 更新并盘点正式与 PRE；ACTION=delete 撤下目标
	$(call action_recipe,publish,deploy)

publish.deploy.deps = publish-guard
define publish.deploy
	@$(PREPARE_DEPENDENCIES)
	$(if $(strip $(SEMANTIC_BATCH) $(DOCUMENT_OUTPUT)),$(publish_batch),$(call publish_full,))
	$(if $(PUBLISH_BOTH),$(call publish_full,--pre))
endef

define publish_full
	@$(RUN_STEP) node srcs/scripts/publish-full.mjs \
		$(if $(PUBLISH_WEBSITE),--website,) \
		$(BUILD_ARGV) \
		$(if $(call enabled,$(FORCE)),--force,) \
		--publish $(if $(call enabled,$(DRY_RUN)),--dry-run,) \
		$(PUBLISH_ARGV) $(1)
endef

PUBLICATION_BUILD_ARGV = $(BUILD_ARGV) --audience publish --semantic-admission locked

define publish_batch
	$(if $(DOCUMENT_OUTPUT),,$(call compile_documents,$(BUILD_CACHE_ROOT)/publication-pre,$(PUBLICATION_BUILD_ARGV)))
	@$(RUN_STEP) node srcs/compiler/publication-command.mjs \
		$(if $(call enabled,$(FORCE)),--stamp-force,) \
		$(if $(SEMANTIC_BATCH),$(call shell_quote,--semantic-batch=$(SEMANTIC_BATCH)),) \
		$(if $(DOCUMENT_OUTPUT),$(call shell_quote,--document-output=$(DOCUMENT_OUTPUT)),) \
		$(if $(call enabled,$(DRY_RUN)),--dry-run,) \
		$(PUBLISH_ARGV)
endef

# 精确删除一个发布目标；脚本只接受已知命名空间，不接受任意 bucket 前缀。

define publish.delete
	@if [ -z $(call shell_quote,$(strip $(TARGET))) ]; then echo '错误：请指定 TARGET=pre、production、集合 id 或 pre/集合 id' >&2; exit 2; fi
	@$(PREPARE_DEPENDENCIES)
	@$(RUN_STEP) node srcs/scripts/remote-delete.mjs $(call shell_quote,$(TARGET)) $(if $(call enabled,$(DRY_RUN)),--dry-run,)
endef
