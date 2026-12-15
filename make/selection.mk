# Select once; compilation, thumbnails and upload consume the same collection list.
# Make's abspath treats spaces as separators. These options name one path.
absolute_path = $(shell "$(DOCS_PYTHON)" -c 'import os,sys; print(os.path.abspath(sys.argv[1]))' $(call shell_quote,$(1)))
enabled = $(filter 1 true yes on,$(strip $(1)))

# SCOPE keeps the common entry points on one selector. Older callers still
# pass DOCUMENT, COLLECTION(S), or ALL directly.
SCOPE_GOALS = build publish preview
NAMED_SCOPE = $(if $(or $(filter $(SCOPE_GOALS),$(MAKECMDGOALS)),$(and $(filter space,$(MAKECMDGOALS)),$(filter clean,$(ACTION)))),$(strip $(SCOPE)),)
NAMED_DOCUMENT = $(if $(filter %.md,$(lastword $(NAMED_SCOPE))),$(NAMED_SCOPE),)
NAMED_ALL = $(if $(and $(filter all,$(NAMED_SCOPE)),$(filter 1,$(words $(NAMED_SCOPE)))),1,)
SELECTED_DOCUMENT = $(or $(DOCUMENT),$(NAMED_DOCUMENT))
SELECTED_ALL = $(or $(call enabled,$(ALL)),$(NAMED_ALL))
SELECTED_COLLECTIONS = $(strip $(COLLECTION) $(COLLECTIONS) $(if $(or $(NAMED_DOCUMENT),$(NAMED_ALL)),,$(NAMED_SCOPE)))
COLLECTION_ARGV = $(foreach collection,$(SELECTED_COLLECTIONS),--collection $(call shell_quote,$(collection)))
ALL_ARGV = $(if $(SELECTED_ALL),--all,)
# Accept source-tree paths from authoring commands and keep one output identity.
DOCUMENT_SELECTION := $(if $(SELECTED_DOCUMENT),$(shell "$(DOCS_PYTHON)" -c 'import sys; print(sys.argv[1].removeprefix(sys.argv[2]).removeprefix("src/"))' $(call shell_quote,$(SELECTED_DOCUMENT)) $(call shell_quote,$(SRC_ROOT)/)))
SCOPE_ARGV = $(ALL_ARGV) $(COLLECTION_ARGV) $(if $(DOCUMENT_SELECTION),--document $(call shell_quote,$(DOCUMENT_SELECTION)),)
BUILD_ARGS ?=
BUILD_ARGV = $(SCOPE_ARGV) \
	$(if $(MAP_DELIVERY),--map-delivery $(call shell_quote,$(MAP_DELIVERY)),) \
	$(if $(PROFILE),--profile $(call shell_quote,$(PROFILE)),) \
	$(if $(SYMBOLS),--symbols $(call shell_quote,$(SYMBOLS)),) \
	$(if $(call enabled,$(PRE)),--preview,) \
	$(BUILD_ARGS)

# A document preview must never replace the default site's committed output.
BUILD_CACHE_ROOT := $(call absolute_path,$(BUILD_CACHE_DIR))
DOCUMENT_PREVIEW_ROOT = $(BUILD_CACHE_ROOT)/document-previews/$(shell "$(DOCS_PYTHON)" -c 'import hashlib,sys; print(hashlib.sha256(sys.argv[1].encode()).hexdigest()[:16])' $(call shell_quote,$(DOCUMENT_SELECTION)))
BUILD_OUTPUT_ROOT := $(if $(AIRI_COMPILER_OUTPUT_ROOT),$(call absolute_path,$(AIRI_COMPILER_OUTPUT_ROOT)),$(if $(SELECTED_DOCUMENT),$(DOCUMENT_PREVIEW_ROOT),$(call absolute_path,$(DIST_ROOT))))
NETWORK_PROFILE_PATH := $(if $(NETWORK_PROFILE),$(call absolute_path,$(NETWORK_PROFILE)))
BUILD_OUTPUT_ENV = AIRI_COMPILER_OUTPUT_ROOT=$(call shell_quote,$(BUILD_OUTPUT_ROOT))

scope-check:
	$(if $(and $(NAMED_SCOPE),$(strip $(DOCUMENT) $(COLLECTION) $(COLLECTIONS) $(call enabled,$(ALL)))),$(error SCOPE 与 DOCUMENT、COLLECTION(S)、ALL=1 只能选一套),)
	@if [ -n $(call shell_quote,$(filter --all --collection --collection=% --document --document=%,$(BUILD_ARGS))) ]; then \
		echo '错误：使用 SCOPE 指定构建范围。' >&2; exit 2; fi
	@if [ -n $(call shell_quote,$(strip $(COLLECTION))) ] && [ -n $(call shell_quote,$(strip $(COLLECTIONS))) ]; then \
		echo '错误：COLLECTION 与 COLLECTIONS 选择其一。' >&2; exit 2; fi
	@if [ -n $(call shell_quote,$(strip $(SELECTED_DOCUMENT))) ] && [ -n $(call shell_quote,$(SELECTED_COLLECTIONS)) ]; then \
		echo '错误：DOCUMENT 与集合选择不能同时使用。' >&2; exit 2; fi
	@if [ -n $(call shell_quote,$(SELECTED_ALL)) ] && [ -n $(call shell_quote,$(strip $(SELECTED_DOCUMENT) $(SELECTED_COLLECTIONS))) ]; then \
		echo '错误：ALL=1 不能与 DOCUMENT、COLLECTION 或 COLLECTIONS 同时使用。' >&2; exit 2; fi

build-guard: scope-check
	@if [ -z $(call shell_quote,$(strip $(SELECTED_DOCUMENT) $(SELECTED_COLLECTIONS) $(SELECTED_ALL))) ]; then \
		echo '错误：请设置 SCOPE=集合、SCOPE=文件.md 或 SCOPE=all。' >&2; exit 2; fi

clean-guard: scope-check
	@if [ -z $(call shell_quote,$(SELECTED_ALL)) ]; then \
		echo '错误：本地产物清理须显式指定 SCOPE=all 或 ALL=1。' >&2; exit 2; fi
