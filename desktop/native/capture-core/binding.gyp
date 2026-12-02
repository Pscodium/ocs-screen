{
  "targets": [
    {
      "target_name": "capture_core",
      "conditions": [
        ["OS=='win'", {
          "sources": [
            "src/addon.cpp",
            "src/CaptureCore.cpp",
            "src/WindowCaptureCore.cpp",
            "src/EncoderCore.cpp",
            "src/SoftwareEncoderCore.cpp",
            "src/CodecApiHelper.cpp",
            "src/AudioCaptureCore.cpp",
            "src/StoreUpdate.cpp",
            "vendor/nvenc/NvEncoder.cpp",
            "vendor/nvenc/NvEncoderD3D11.cpp",
            "../transport-core/src/TransportCore.cpp",
            "vendor/rnnoise/src/denoise.c",
            "vendor/rnnoise/src/rnn.c",
            "vendor/rnnoise/src/pitch.c",
            "vendor/rnnoise/src/kiss_fft.c",
            "vendor/rnnoise/src/celt_lpc.c",
            "vendor/rnnoise/src/nnet.c",
            "vendor/rnnoise/src/nnet_default.c",
            "vendor/rnnoise/src/parse_lpcnet_weights.c",
            "vendor/rnnoise/src/rnnoise_tables.c",
            "vendor/rnnoise/src/rnnoise_data.c"
          ],
          "defines": [
            "OPUS_X86_MAY_HAVE_SSE",
            "OPUS_X86_MAY_HAVE_SSE2"
          ],
          "include_dirs": [
            "vendor/rnnoise/include",
            "<!@(node -p \"require('node-addon-api').include\")",
            "vendor/nvenc",
            "vendor/nvenc/Interface",
            "../transport-core/src",
            "C:/vcpkg/installed/x64-windows/include",
            "C:/vcpkg/installed/x64-windows/include/opus"
          ],
          "libraries": [
            "d3d11.lib",
            "dxgi.lib",
            "user32.lib",
            "version.lib",
            "gdi32.lib",
            "avrt.lib",
            "ole32.lib",
            "windowsapp.lib",
            "mfplat.lib",
            "mfuuid.lib",
            "propsys.lib",
            "mmdevapi.lib",
            "<(module_root_dir)/vendor/nvenc/Lib/nvencodeapi.lib",
            "C:/vcpkg/installed/x64-windows/lib/datachannel.lib",
            "C:/vcpkg/installed/x64-windows/lib/opus.lib"
          ],
          "msvs_settings": {
            "VCCLCompilerTool": {
              "ExceptionHandling": 1,
              "AdditionalOptions": ["/std:c++17"]
            },
            "VCLinkerTool": {
              "DelayLoadDLLs": ["nvEncodeAPI64.dll"],
              "AdditionalDependencies": ["delayimp.lib"]
            }
          },
          "copies": [
            {
              "destination": "<(PRODUCT_DIR)",
              "files": [
                "C:/vcpkg/installed/x64-windows/bin/datachannel.dll",
                "C:/vcpkg/installed/x64-windows/bin/juice.dll",
                "C:/vcpkg/installed/x64-windows/bin/srtp2.dll",
                "C:/vcpkg/installed/x64-windows/bin/libcrypto-3-x64.dll",
                "C:/vcpkg/installed/x64-windows/bin/libssl-3-x64.dll",
                "C:/vcpkg/installed/x64-windows/bin/opus.dll"
              ]
            }
          ]
        }]
      ]
    }
  ]
}
