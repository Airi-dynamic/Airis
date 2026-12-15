BLOG_DRAFTS = $(call enabled,$(DRAFTS))
BLOG_OUTPUT_ROOT = $(if $(BLOG_DRAFTS),.cache/site/blog-preview,.cache/site/blog-public)

blog-new: ## blog 新建草稿，逐项填写字段
	@$(PREPARE_DEPENDENCIES)
	@node srcs/blog/author.mjs new $(call shell_quote,$(TITLE)) $(call shell_quote,$(POST))

blog-ready: ## blog 发布草稿为正式稿，选择草稿和文章时间
	@$(PREPARE_DEPENDENCIES)
	@node srcs/blog/author.mjs ready $(call shell_quote,$(POST)) $(call shell_quote,$(DATE))

blog-withdraw: ## blog 将正式稿撤回草稿，保留文章与配图
	@$(PREPARE_DEPENDENCIES)
	@node srcs/blog/author.mjs withdraw $(call shell_quote,$(POST))

blog: $$(call action_deps,blog,build) ## blog 本地构建与预览；ACTION=build|preview|archive
	$(call action_recipe,blog,build)

define blog.archive
	@$(PREPARE_DEPENDENCIES)
	@$(RUN_STEP) node srcs/blog/author.mjs remove $(call shell_quote,$(POST))
endef

blog.build = $(call build_blog,$(if $(call enabled,$(PREVIEW)),start,touch))
blog.preview = $(call build_blog,start)
define build_blog
	$(if $(and $(BLOG_DRAFTS),$(filter-out 127.0.0.1 localhost ::1,$(HOST))),$(error 草稿预览仅监听回环地址))
	@$(PREPARE_DEPENDENCIES)
	@$(RUN_STEP) node srcs/blog/build.mjs $(if $(BLOG_DRAFTS),--drafts)
	@$(call preview_command,$(BLOG_OUTPUT_ROOT),$(1))
endef

blog-publish: ## blog 更新线上博客，交互选择发布路径
blog-republish: ## blog 框架变更后重建正式稿并更新默认发布目标
blog-publish blog-republish:
	$(if $(BLOG_DRAFTS),$(error 公开发布只接受正式稿))
	@$(PREPARE_DEPENDENCIES)
	@node srcs/blog/build.mjs \
		$(if $(call enabled,$(DRY_RUN)),--check-public,--publish) \
		$(if $(strip $(BLOG_TARGET)),--target=$(call shell_quote,$(BLOG_TARGET)),$(if $(filter blog-republish,$@),--use-default-target)) \
		$(if $(strip $(PAGES_REPO)),--pages-repo=$(call shell_quote,$(PAGES_REPO)))
