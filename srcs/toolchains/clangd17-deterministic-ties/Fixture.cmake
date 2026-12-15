# A dedicated native fixture, not an application-level reimplementation of Dex.
set(LLVM_LINK_COMPONENTS Support)
add_clang_executable(clangd-dex-stability DexStability.cpp)
target_link_libraries(clangd-dex-stability PRIVATE clangDaemon)
# Retain the original source in the second executable for an actual negative
# control. Its definitions satisfy the archive's Dex references before linking.
add_clang_executable(clangd-dex-stability-upstream
  DexStability.cpp Dex.upstream.cpp)
target_link_libraries(clangd-dex-stability-upstream PRIVATE clangDaemon)
target_include_directories(clangd-dex-stability-upstream PRIVATE
  ${CMAKE_CURRENT_SOURCE_DIR}/..)
