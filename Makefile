.DEFAULT_GOAL := help

# Framework management is available before a data checkout is registered.
FRAMEWORK_VERSION_GOAL := $(if $(filter version,$(MAKECMDGOALS)),$(if $(filter 1,$(words $(MAKECMDGOALS))),$(filter show major,$(or $(ACTION),show))))
FRAMEWORK_HELP_GOAL := $(if $(filter-out help site,$(MAKECMDGOALS)),,1)
ifeq ($(strip $(AIRI_DOCS_ASSEMBLED_SITE)$(FRAMEWORK_VERSION_GOAL)$(FRAMEWORK_HELP_GOAL)),)
LOCAL_SITE := $(shell git config --local --get airi.site 2>/dev/null)
EXAMPLE_GOALS := build preview verify resources
ifeq ($(strip $(wildcard docs)$(filter-out $(EXAMPLE_GOALS) help,$(MAKECMDGOALS))),)
EXAMPLE_SITE := $(dir $(wildcard examples/minimal-site/site-layout.json))
endif
REGISTERED_SITE := $(or $(SITE),$(LOCAL_SITE),$(EXAMPLE_SITE))
endif

ifneq ($(strip $(REGISTERED_SITE)),)
.DEFAULT_GOAL := registered-site
.PHONY: registered-site $(MAKECMDGOALS)
$(filter-out registered-site,$(MAKECMDGOALS)): registered-site
	@:
registered-site:
	+@SITE=$(call shell_quote_site,$(REGISTERED_SITE)) AIRI_DOCS_MAKE=$(call shell_quote_site,$(MAKE)) \
		python3 srcs/ops/registered_site.py make $(MAKECMDGOALS:registered-site=)
shell_quote_site = '$(subst ','\'',$(1))'
else
.SECONDEXPANSION:

# GNU Make 4.1 also expands prerequisites of unrelated targets. Validate
# their actions only when explicitly requested or when their recipe runs.
selected_action = $(or $(strip $(ACTION)),$(1))
check_action = $(if $(filter undefined,$(origin $(1).$(call selected_action,$(2)))),$(error $(1): 未知 ACTION=$(ACTION)，用 make help TOPIC=$(1) 查看))
action_deps = $(if $(filter $(1),$(MAKECMDGOALS)),$(call check_action,$(1),$(2)))$($(1).$(call selected_action,$(2)).deps)
action_recipe = $(call check_action,$(1),$(2))$($(1).$(call selected_action,$(2)))
shell_quote = '$(subst ','\'',$(1))'

ifneq ($(filter-out help site,$(or $(MAKECMDGOALS),help)),)
include make/environment.mk
include make/selection.mk
endif
include make/build.mk
include make/blog.mk
include make/quality.mk
include make/publish.mk
include make/authoring.mk
include make/projects.mk
include make/space.mk
include make/help.mk

site: ## maintenance 站点登记；ACTION=status|register
	$(call action_recipe,site,status)
site.status = @python3 srcs/ops/registered_site.py status
site.register = @python3 srcs/ops/registered_site.py register $(call shell_quote,$(SITE)) $(if $(strip $(RUNTIME)),$(call shell_quote,$(RUNTIME)),)

PUBLIC_GOALS := $(shell LC_ALL=C awk -v mode=goals -f srcs/ops/make_targets.awk $(MAKEFILE_LIST))
.PHONY: $(PUBLIC_GOALS) host-env scope-check build-guard clean-guard publish-guard
endif
