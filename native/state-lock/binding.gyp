{
  "targets": [
    {
      "target_name": "state_lock",
      "sources": ["<@(addon_sources)"],
      "conditions": [["OS=='mac'", { "libraries": ["-framework Security", "-framework CoreFoundation"] }]],
      "defines": ["NAPI_VERSION=10"],
      "cflags_cc": ["-std=c++17"],
      "xcode_settings": {
        "CLANG_CXX_LANGUAGE_STANDARD": "c++17",
        "MACOSX_DEPLOYMENT_TARGET": "12.0"
      }
    }
  ]
}
