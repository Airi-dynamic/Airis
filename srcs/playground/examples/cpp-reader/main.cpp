#include <string_view>

constexpr std::string_view greeting() { return "hello"; }
int main() { return greeting().size() == 5 ? 0 : 1; }
