// Exact bounded arithmetic only. Storage, decoding and cancellation stay in JS.
#include <node_api.h>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

namespace {
constexpr size_t maximum_raw = 2 * 1024 * 1024;
constexpr size_t maximum_height = 0xffffffffU / 65025U;
const napi_type_tag context_tag = {0x5106b5cd94608145ULL, 0xbdc6518a07f6849aULL};
void check(napi_status status) {
  if (status != napi_ok) throw std::runtime_error("native area argument failure");
}
void require(bool condition, const char* message) {
  if (!condition) throw std::runtime_error(message);
}
double number(napi_env env, napi_value value) {
  double result;
  check(napi_get_value_double(env, value, &result));
  require(std::isfinite(result), "nonfinite native area argument");
  return result;
}
napi_value field(napi_env env, napi_value value, const char* name) {
  napi_value result;
  check(napi_get_named_property(env, value, name, &result));
  return result;
}
double number_field(napi_env env, napi_value value, const char* name) {
  return number(env, field(env, value, name));
}
std::string string(napi_env env, napi_value value) {
  size_t size;
  check(napi_get_value_string_utf8(env, value, nullptr, 0, &size));
  require(size <= 1024, "oversize native area digest");
  std::vector<char> bytes(size + 1);
  check(napi_get_value_string_utf8(env, value, bytes.data(), bytes.size(), &size));
  return {bytes.data(), size};
}
size_t integer(double value, size_t maximum) {
  require(value >= 1 && value <= maximum && std::floor(value) == value,
          "invalid native area dimensions");
  return static_cast<size_t>(value);
}
uint8_t byte(double value) {
  // Math.round ties toward +infinity; adding .5 first can round prematurely.
  if (std::isnan(value) || value <= 0) return 0;
  if (value >= 255) return 255;
  const double base = std::floor(value);
  return static_cast<uint8_t>(base + (value - base >= .5 ? 1 : 0));
}
struct Part {
  std::string digest;
  double from, to, image_top, image_span;
};
struct Context {
  napi_env env = nullptr;
  ~Context() {
    if (output_ref) napi_delete_reference(env, output_ref);
  }
  size_t width, height, stride, y = 0, index = 0;
  double divisor, source_divisor, cursor = 0, to = 0;
  bool row = false, done = false, closed = false;
  std::vector<Part> plan;
  std::vector<double> sums;
  napi_ref output_ref = nullptr;
  uint8_t* output = nullptr;
};
void dispose(napi_env env, Context* context) {
  if (context->output_ref) {
    napi_delete_reference(env, context->output_ref);
    context->output_ref = nullptr;
  }
  context->output = nullptr;
  std::vector<double>().swap(context->sums);
  std::vector<Part>().swap(context->plan);
  context->closed = true;
}
void finalize(napi_env env, void* value, void*) {
  auto* context = static_cast<Context*>(value);
  dispose(env, context);
  delete context;
}
Context* owned(napi_env env, napi_value value) {
  bool tagged = false;
  void* pointer = nullptr;
  check(napi_check_object_type_tag(env, value, &context_tag, &tagged));
  require(tagged, "expected native area context");
  check(napi_unwrap(env, value, &pointer));
  auto* context = static_cast<Context*>(pointer);
  require(context && !context->closed, "closed native area context");
  return context;
}
template <napi_value (*run)(napi_env, napi_callback_info)>
napi_value guarded(napi_env env, napi_callback_info info) {
  try {
    return run(env, info);
  } catch (const std::exception& error) {
    napi_throw_error(env, nullptr, error.what());
    return nullptr;
  }
}
napi_value prefix(napi_env env, napi_callback_info info) {
  size_t count = 3;
  napi_value args[3];
  check(napi_get_cb_info(env, info, &count, args, nullptr, nullptr));
  require(count == 3, "expected native area pixels, width and height");
  bool is_buffer = false;
  check(napi_is_buffer(env, args[0], &is_buffer));
  require(is_buffer, "expected pixel Buffer");
  void* bytes;
  size_t length;
  check(napi_get_buffer_info(env, args[0], &bytes, &length));
  const size_t width = integer(number(env, args[1]), maximum_raw / 4),
               height = integer(number(env, args[2]), maximum_height);
  require(width <= maximum_raw / 4 / height && length == width * height * 4,
          "invalid native area pixels");
  const size_t stride = width * 4, elements = (height + 1) * stride;
  napi_value array, result;
  void* memory;
  check(napi_create_arraybuffer(env, elements * sizeof(uint32_t), &memory, &array));
  auto* values = static_cast<uint32_t*>(memory);
  const auto* data = static_cast<uint8_t*>(bytes);
  std::fill(values, values + stride, 0);
  for (size_t y = 0; y < height; y++)
    for (size_t x = 0; x < stride; x += 4) {
      const size_t i = y * stride + x, next = i + stride;
      const uint32_t alpha = data[i + 3];
      values[next] = values[i] + data[i] * alpha;
      values[next + 1] = values[i + 1] + data[i + 1] * alpha;
      values[next + 2] = values[i + 2] + data[i + 2] * alpha;
      values[next + 3] = values[i + 3] + alpha;
    }
  check(napi_create_typedarray(env, napi_uint32_array, elements, array, 0, &result));
  return result;
}
napi_value create(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value args[1];
  check(napi_get_cb_info(env, info, &count, args, nullptr, nullptr));
  require(count == 1, "expected native area reduction input");
  auto context = std::make_unique<Context>();
  context->env = env;
  context->width = integer(number_field(env, args[0], "width"), maximum_raw / 4);
  context->height = integer(number_field(env, args[0], "height"), maximum_raw / 4);
  require(context->width <= maximum_raw / 4 / context->height, "oversize native area target");
  context->stride = context->width * 4;
  context->divisor = number_field(env, args[0], "divisor");
  context->source_divisor = number_field(env, args[0], "sourceDivisor");
  require(context->source_divisor > 0 && context->divisor >= context->source_divisor,
          "invalid native area divisor");
  napi_value plan = field(env, args[0], "plan");
  bool is_array;
  check(napi_is_array(env, plan, &is_array));
  require(is_array, "expected native area plan");
  uint32_t size;
  check(napi_get_array_length(env, plan, &size));
  require(size > 0 && size <= 1048576, "invalid native area plan length");
  context->plan.reserve(size);
  for (uint32_t i = 0; i < size; i++) {
    napi_value value;
    check(napi_get_element(env, plan, i, &value));
    context->plan.push_back({string(env, field(env, value, "digest")),
                             number_field(env, value, "from"), number_field(env, value, "to"),
                             number_field(env, value, "imageTop"),
                             number_field(env, value, "imageSpan")});
  }
  context->sums.resize(context->stride, 0);
  napi_value output, result;
  void* memory;
  check(napi_create_buffer(env, context->stride * context->height, &memory, &output));
  context->output = static_cast<uint8_t*>(memory);
  std::fill(context->output, context->output + context->stride * context->height, 0);
  check(napi_create_reference(env, output, 1, &context->output_ref));
  check(napi_create_object(env, &result));
  check(napi_type_tag_object(env, result, &context_tag));
  const napi_status wrapped = napi_wrap(env, result, context.get(), finalize, nullptr, nullptr);
  if (wrapped != napi_ok) {
    dispose(env, context.get());
    check(wrapped);
  }
  context.release();
  return result;
}
struct Point {
  size_t offset;
  double fraction;
};
Point point(double t, size_t height, size_t stride) {
  const double row = std::max(0.0, std::min(static_cast<double>(height - 1), std::floor(t)));
  return {static_cast<size_t>(row) * stride, t - row};
}
napi_value step(napi_env env, napi_callback_info info) {
  size_t count = 4;
  napi_value args[4];
  check(napi_get_cb_info(env, info, &count, args, nullptr, nullptr));
  require(count == 1 || count == 4, "expected context and optional source prefix");
  auto& context = *owned(env, args[0]);
  require(!context.done, "native area reduction already completed");
  uint32_t* prefix = nullptr;
  size_t source_height = 0;
  std::string digest;
  if (count == 4) {
    const size_t width = integer(number(env, args[2]), maximum_raw / 4);
    source_height = integer(number(env, args[3]), maximum_height);
    require(width == context.width, "Canonical source width differs from target");
    napi_typedarray_type type;
    size_t length, offset;
    void* memory;
    napi_value array;
    check(napi_get_typedarray_info(env, args[1], &type, &length, &memory, &array, &offset));
    require(type == napi_uint32_array && length == (source_height + 1) * context.stride && memory,
            "invalid native area prefix");
    prefix = static_cast<uint32_t*>(memory);
    digest = context.plan[context.index].digest;
  }
  const double epsilon = 1e-10 * std::max(1.0, context.divisor);
  while (context.y < context.height) {
    if (!context.row) {
      std::fill(context.sums.begin(), context.sums.end(), 0);
      const double from = -context.divisor + static_cast<double>(context.y) * context.divisor;
      context.to = from + context.divisor;
      context.cursor = from;
      context.row = true;
    }
    while (context.cursor < context.to - epsilon) {
      while (context.index < context.plan.size() - 1 &&
             context.plan[context.index].to <= context.cursor + epsilon)
        context.index++;
      const auto& part = context.plan[context.index];
      const double end = std::min(context.to, part.to);
      require(end > context.cursor, "Native pyramid source made no progress");
      if (!prefix || digest != part.digest) {
        napi_value result;
        check(napi_create_string_utf8(env, part.digest.data(), part.digest.size(), &result));
        return result;
      }
      require(std::abs(static_cast<double>(source_height) * context.source_divisor -
                       part.image_span) <= 1e-7 * std::max(1.0, part.image_span),
              "Canonical source geometry differs from pixels");
      const double start_pixel = (context.cursor - part.image_top) / context.source_divisor;
      const double end_pixel = (end - part.image_top) / context.source_divisor;
      const auto start = point(start_pixel, source_height, context.stride),
                 finish = point(end_pixel, source_height, context.stride);
      for (size_t x = 0; x < context.stride; x++) {
        const size_t a = start.offset + x, b = finish.offset + x;
        // Cast before subtraction: JS Uint32 values participate in Float64 arithmetic.
        context.sums[x] +=
            (static_cast<double>(prefix[b]) +
             finish.fraction * (static_cast<double>(prefix[b + context.stride]) - prefix[b]) -
             prefix[a] -
             start.fraction * (static_cast<double>(prefix[a + context.stride]) - prefix[a])) *
            context.source_divisor;
      }
      context.cursor = end;
    }
    for (size_t x = 0; x < context.stride; x += 4) {
      const double alpha = context.sums[x + 3];
      const size_t at = context.y * context.stride + x;
      if (alpha > 0) {
        context.output[at] = byte(context.sums[x] / alpha);
        context.output[at + 1] = byte(context.sums[x + 1] / alpha);
        context.output[at + 2] = byte(context.sums[x + 2] / alpha);
      }
      context.output[at + 3] = byte(alpha / context.divisor);
    }
    context.y++;
    context.row = false;
  }
  context.done = true;
  napi_value result;
  check(napi_get_reference_value(env, context.output_ref, &result));
  return result;
}
napi_value close(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value args[1], result;
  check(napi_get_cb_info(env, info, &count, args, nullptr, nullptr));
  require(count == 1, "expected native area context");
  dispose(env, owned(env, args[0]));
  check(napi_get_undefined(env, &result));
  return result;
}
napi_value init(napi_env env, napi_value exports) {
  try {
    const napi_property_descriptor methods[] = {
        {"prefix", nullptr, guarded<prefix>, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"create", nullptr, guarded<create>, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"step", nullptr, guarded<step>, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"close", nullptr, guarded<close>, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    check(napi_define_properties(env, exports, 4, methods));
    return exports;
  } catch (const std::exception& error) {
    napi_throw_error(env, nullptr, error.what());
    return nullptr;
  }
}
}  // namespace
NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
