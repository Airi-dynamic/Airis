BLOG_DRAFTS = $(call enabled,$(DRAFTS))
BLOG_OUTPUT_ROOT = $(if $(BLOG_DRAFTS),.cache/site/blog-preview,.cache/site/blog-public)

blog: $$(call action_deps,blog,build) ## blog ACTION=new|preview|ready|publish|withdraw|archive，默认 build
	$(call action_recipe,blog,build)

blog.new = $(call blog_author,new,$(TITLE),$(POST))
blog.ready = $(call blog_author,ready,$(POST),$(DATE))
blog.withdraw = $(call blog_author,withdraw,$(POST))
blog.archive = $(call blog_author,remove,$(POST))
define blog_author
	@$(PREPARE_DEPENDENCIES)
	@$(if $(filter remove,$(1)),$(RUN_STEP) )node srcs/blog/author.mjs $(1) $(call shell_quote,$(2)) $(call shell_quote,$(3))
endef

blog.build = $(call build_blog,$(if $(call enabled,$(PREVIEW)),start,touch))
blog.preview = $(call build_blog,start)
define build_blog
	$(if $(and $(BLOG_DRAFTS),$(filter-out 127.0.0.1 localhost ::1,$(HOST))),$(error 草稿预览仅监听回环地址))
	@$(PREPARE_DEPENDENCIES)
	@$(RUN_STEP) node srcs/blog/build.mjs $(if $(BLOG_DRAFTS),--drafts)
	@$(call preview_command,$(BLOG_OUTPUT_ROOT),$(1))
endef

define blog.publish
	$(if $(BLOG_DRAFTS),$(error 公开发布只接受正式稿))
	@$(PREPARE_DEPENDENCIES)
	@node srcs/blog/build.mjs \
		$(if $(call enabled,$(DRY_RUN)),--check-public,--publish) \
		$(if $(strip $(BLOG_TARGET)),--target=$(call shell_quote,$(BLOG_TARGET)),$(if $(filter blog-republish,$@),--use-default-target)) \
		$(if $(strip $(PAGES_REPO)),--pages-repo=$(call shell_quote,$(PAGES_REPO)))
endef

# Resolve old command lines without advertising extra targets to completion.
BLOG_ALIASES := blog-new blog-ready blog-withdraw blog-publish blog-republish
ifneq ($(filter $(BLOG_ALIASES),$(MAKECMDGOALS)),)
.PHONY: $(BLOG_ALIASES)
blog.republish = $(blog.publish)
$(BLOG_ALIASES): blog-%:
	$(blog.$*)
endif
