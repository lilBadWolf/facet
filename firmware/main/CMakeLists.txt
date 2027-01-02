# The persona pack: the one the web face uses (built by tools/build_pack.py), or, when present,
# firmware/pack.local.json: a pack exported from Studio (git-ignored, your own edits).
set(PACK "${CMAKE_CURRENT_LIST_DIR}/../../web/pack.json")
if(EXISTS "${CMAKE_CURRENT_LIST_DIR}/../pack.local.json")
    set(PACK "${CMAKE_CURRENT_LIST_DIR}/../pack.local.json")
    message(STATUS "Facet: embedding firmware/pack.local.json")
endif()
# Copied under one name, so the embedded symbol stays _binary_pack_json_start.
if(NOT CMAKE_BUILD_EARLY_EXPANSION)
    configure_file("${PACK}" "${CMAKE_CURRENT_BINARY_DIR}/pack.json" COPYONLY)
endif()

idf_component_register(
    SRCS "main.c" "net.c" "link.c" "audio.c" "brain.c" "text.c" "face.c" "round.c" "stuck.c" "pack.c" "pmu.c" "imu.c" "storage.c" "server.c" "sprites.c" "mcp.c" "lv_mem_psram.c" "wyoming.c" "../common/vad.c" "../common/ears.c" "../common/ima.c" "improv.c" "devcfg.c" "ready.c" "room.c" "near.c" "nomad.c" "remote.c"
    # ../common holds facet_link.h, the ESP-NOW protocol shared with firmware-node/.
    INCLUDE_DIRS "." "../common"
    REQUIRES board bt json esp_http_client esp-tls esp_http_server esp_wifi esp_timer nvs_flash esp_driver_gpio esp_driver_usb_serial_jtag esp_app_format app_update mbedtls fatfs
    EMBED_TXTFILES "${CMAKE_CURRENT_BINARY_DIR}/pack.json"
)

# lv_mem_psram.c is only referenced from LVGL, which links after main: pull it in.
target_link_libraries(${COMPONENT_LIB} INTERFACE "-u lv_mem_init")
