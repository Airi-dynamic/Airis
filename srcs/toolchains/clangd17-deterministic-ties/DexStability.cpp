// Native clangd Dex regression fixture. LLVM upstream remains Apache-2.0
// with LLVM exception; this fixture and the tie patch use the same license.
#include "index/dex/Dex.h"
#include "index/Symbol.h"
#include "llvm/Support/raw_ostream.h"
#include <algorithm>
#include <numeric>
#include <random>
#include <vector>

using namespace clang::clangd;
int main() {
  constexpr unsigned Count = 1200; // Exceeds the native 10 * 100 iterator cap.
  std::vector<Symbol> Original;
  Original.reserve(Count);
  for (unsigned I = 0; I < Count; ++I) {
    Symbol S;
    S.ID = SymbolID("docs-native-dex-status-" + std::to_string(I));
    S.Name = "status";
    S.Scope = "";
    Original.push_back(S);
  }
  std::vector<SymbolID> Expected;
  for (const auto &S : Original)
    Expected.push_back(S.ID);
  std::sort(Expected.begin(), Expected.end());
  Expected.resize(10);
  FuzzyFindRequest Request;
  Request.Query = "status";
  Request.AnyScope = true;
  Request.Limit = 10;
  std::mt19937 Random(170003);
  unsigned Differences = 0;
  for (unsigned Pass = 0; Pass < 64; ++Pass) {
    auto Symbols = Original;
    std::shuffle(Symbols.begin(), Symbols.end(), Random);
    dex::Dex Index(Symbols, RefSlab(), RelationSlab());
    std::vector<SymbolID> Actual;
    const bool More = Index.fuzzyFind(Request, [&](const Symbol &S) {
      Actual.push_back(S.ID);
    });
    if (!More || Actual != Expected)
      ++Differences;
  }
  // The change must only break exact ties, not overrule actual quality.
  auto Quality = Original;
  Quality.back().References = 100000;
  dex::Dex QualityIndex(Quality, RefSlab(), RelationSlab());
  std::vector<SymbolID> QualityResult;
  Request.Limit = 1;
  QualityIndex.fuzzyFind(Request, [&](const Symbol &S) {
    QualityResult.push_back(S.ID);
  });
  const bool PreservesQuality = QualityResult.size() == 1 &&
                                QualityResult.front() == Quality.back().ID;
  llvm::outs() << "{\"nativeDex\":true,\"permutations\":64,\"symbols\":1200,"
               << "\"differences\":" << Differences
               << ",\"preservesQuality\":"
               << (PreservesQuality ? "true" : "false") << "}\n";
  return Differences || !PreservesQuality ? 1 : 0;
}
