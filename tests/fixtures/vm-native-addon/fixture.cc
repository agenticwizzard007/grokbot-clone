#include <node_api.h>
#include <numeric>
#include <vector>

napi_value Init(napi_env env, napi_value exports) {
  const std::vector<int> values{10, 20, 12};
  napi_value answer;
  napi_create_int32(env, std::accumulate(values.begin(), values.end(), 0), &answer);
  napi_set_named_property(env, exports, "answer", answer);
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
