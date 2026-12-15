// SPDX-License-Identifier: MIT
// Local deterministic search fixture; no business-repository semantics.
namespace search_fixture {
int observed = 0;

void consume(int value) {
    observed = value;
}

void sample_run() {
    int sample = 7;
    consume(sample);
}
} // namespace search_fixture
