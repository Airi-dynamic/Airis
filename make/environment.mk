# 本机开发环境与 srcs/ops/dev-env.sh 共用已有 Python 的发现规则。
ifeq ($(shell uname -s),Darwin)
# Non-interactive SSH shells do not load Homebrew's shellenv. Preserve the
# caller's preferred tools, then discover installed Node, Git LFS and compilers.
export PATH := $(PATH):/opt/homebrew/bin:/usr/local/bin
endif

DOCS_PYTHON_BIN := $(shell sh srcs/ops/python-runtime.sh)
ifeq ($(DOCS_PYTHON_BIN),)
$(error Failed to prepare Python; see the bootstrap error above)
endif
export PATH := $(DOCS_PYTHON_BIN):$(PATH)
DOCS_PYTHON := $(DOCS_PYTHON_BIN)/python3

# 可选静态索引的离线项目恢复需要 git-lfs；与 dev-env.sh 使用同一用户级工具。
DOCS_SYMBOL_LFS_BIN := $(HOME)/.local/share/docs-symbol-tools/git-lfs-3.6.1
ifneq ($(wildcard $(DOCS_SYMBOL_LFS_BIN)/git-lfs),)
export PATH := $(DOCS_SYMBOL_LFS_BIN):$(PATH)
endif

# bootstrap.json 只负责依赖安装前的 Node 与路径；完整配置由 project.yaml 统一加载。
BOOTSTRAP := config/bootstrap.json
BOOTSTRAP_MAKE := $(shell "$(DOCS_PYTHON)" srcs/ops/make_bootstrap.py "$(BOOTSTRAP)" || echo __AIRI_BOOTSTRAP_FAILED__)
ifeq ($(BOOTSTRAP_MAKE),__AIRI_BOOTSTRAP_FAILED__)
$(error Failed to load $(BOOTSTRAP); see the bootstrap error above)
endif
include $(BOOTSTRAP_MAKE)
NODE_MAJOR := $(word 1,$(subst ., ,$(NODE_VERSION)))
NODE_DIR := $(HOME)/.local/node-v$(NODE_VERSION)
NODE_BIN := $(NODE_DIR)/bin
export PATH := $(NODE_BIN):$(HOME)/.local/node-v$(NODE_MAJOR)/bin:$(PATH)

# 旧 Linux 开发机可在用户目录补齐 Chrome 的 NSS/NSPR；不替换系统共享库。
DOCS_BROWSER_LIB := $(HOME)/.local/lib/docs-browser/usr/lib/x86_64-linux-gnu
ifneq ($(wildcard $(DOCS_BROWSER_LIB)/libnss3.so),)
export LD_LIBRARY_PATH := $(DOCS_BROWSER_LIB)$(if $(LD_LIBRARY_PATH),:$(LD_LIBRARY_PATH))
endif

# One progress session per top-level Make, inherited by recursive invocations.
PROGRESS ?= auto
VERBOSE ?= 0
export DOCS_PROGRESS := $(PROGRESS)
export DOCS_VERBOSE := $(VERBOSE)
export npm_config_loglevel := $(if $(filter 1 true yes,$(VERBOSE)),notice,silent)
ifndef DOCS_TASK_SESSION
export DOCS_TASK_SESSION := $(shell "$(DOCS_PYTHON)" -c 'import os,uuid; print(str(os.getppid())+"-"+uuid.uuid4().hex)')
endif

# Results stay on stdout; progress and diagnostics share the session presenter.
RUN_STEP_BASE = python3 "$(CURDIR)/srcs/ops/run_build_step.py" --stage "$@" --log-dir "$(BUILD_CACHE_ROOT)/diagnostics/commands"
RUN_STEP = $(RUN_STEP_BASE) --
RUN_STEP_LOG = $(RUN_STEP_BASE) --stdout log --

PREPARE_DEPENDENCIES = $(RUN_STEP_LOG) python3 srcs/ops/prepare_dependencies.py

host-env:
	@$(PREPARE_DEPENDENCIES)
	@node srcs/tools/space-hint.mjs || true
