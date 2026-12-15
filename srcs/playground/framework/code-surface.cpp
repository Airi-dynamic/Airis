#include <string>
#include <vector>

struct InspectionReadingState {
    std::vector<std::string> tabs; // 保存本次打开的源码标签。
    double font_scale = 1.125;     // 小数字号用于观察读点恢复。
};

std::string describe(const InspectionReadingState& state) {
    const auto endpoint = "https://docs.example.invalid/source"; // 字符串中的双斜杠不表示注释。
    const auto pattern = R"inspect(/* literal */ // literal)inspect"; // 原始字符串保留原文。
    return std::to_string(state.tabs.size()) + "\t" + pattern + endpoint;
}
